require("dotenv").config();

const express = require("express");
const session = require("express-session");
const bcrypt = require("bcryptjs");
const multer = require("multer");
const Stripe = require("stripe");
const { Pool } = require("pg");
const path = require("path");
const fs = require("fs");

const app = express();

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes("localhost")
    ? false
    : { rejectUnauthorized: false }
});

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

const PORT = process.env.PORT || 3000;
const BASE_URL = process.env.BASE_URL;

const uploadDir = path.join(__dirname, "uploads");
fs.mkdirSync(uploadDir, { recursive: true });

app.set("trust proxy", 1);

app.post(
  "/api/webhook",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    let event;

    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        req.headers["stripe-signature"],
        process.env.STRIPE_WEBHOOK_SECRET
      );
    } catch (error) {
      return res.status(400).send("Webhook inválido");
    }

    try {
      if (event.type === "checkout.session.completed") {
        const checkout = event.data.object;

        if (checkout.payment_status === "paid") {
          const userId = Number(checkout.metadata.userId);

          const paymentMethods =
            await stripe.paymentMethods.list({
              customer: checkout.customer,
              type: "card",
              limit: 1
            });

          if (!paymentMethods.data.length) {
            throw new Error("No hay tarjeta disponible");
          }

          const subscription =
            await stripe.subscriptions.create({
              customer: checkout.customer,
              default_payment_method:
                paymentMethods.data[0].id,
              items: [{
                price_data: {
                  currency: "usd",
                  unit_amount: 100,
                  recurring: {
                    interval: "month"
                  },
                  product: "prod_biblioteca_libre"
                }
              }],
              trial_period_days: 30,
              metadata: {
                userId: String(userId)
              }
            });

          await pool.query(
            `UPDATE users
             SET stripe_subscription_id=$1,
                 subscription_status=$2,
                 trial_end=to_timestamp($3)
             WHERE id=$4`,
            [
              subscription.id,
              subscription.status,
              subscription.trial_end,
              userId
            ]
          );
        }
      }

      if (
        event.type === "customer.subscription.updated" ||
        event.type === "customer.subscription.deleted"
      ) {
        const subscription = event.data.object;

        await pool.query(
          `UPDATE users
           SET subscription_status=$1,
               cancel_at_period_end=$2
           WHERE stripe_subscription_id=$3`,
          [
            subscription.status,
            subscription.cancel_at_period_end,
            subscription.id
          ]
        );
      }

      if (event.type === "invoice.payment_failed") {
        const invoice = event.data.object;

        await pool.query(
          `UPDATE users
           SET subscription_status='past_due'
           WHERE stripe_customer_id=$1`,
          [invoice.customer]
        );
      }

      res.json({ received: true });

    } catch (error) {
      console.error(error);
      res.status(500).json({ error: "Error procesando webhook" });
    }
  }
);

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

app.use(
  session({
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production"
    }
  })
);

const upload = multer({
  dest: uploadDir,
  limits: { fileSize: 30 * 1024 * 1024 }
});

async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT DEFAULT 'user',
      stripe_customer_id TEXT,
      stripe_subscription_id TEXT,
      subscription_status TEXT DEFAULT 'inactive',
      trial_end TIMESTAMPTZ,
      cancel_at_period_end BOOLEAN DEFAULT FALSE
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS books (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      author TEXT NOT NULL,
      description TEXT,
      category TEXT NOT NULL,
      cover_path TEXT,
      pdf_path TEXT
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS saved_books (
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      book_id INTEGER REFERENCES books(id) ON DELETE CASCADE,
      PRIMARY KEY(user_id, book_id)
    )
  `);

  if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
    const hash = await bcrypt.hash(
      process.env.ADMIN_PASSWORD,
      12
    );

    await pool.query(
      `INSERT INTO users(email,password_hash,role)
       VALUES($1,$2,'admin')
       ON CONFLICT(email) DO NOTHING`,
      [process.env.ADMIN_EMAIL.toLowerCase(), hash]
    );
  }
}

async function auth(req, res, next) {
  if (!req.session.userId) {
    return res.status(401).json({
      error: "Inicia sesión"
    });
  }

  const result = await pool.query(
    "SELECT * FROM users WHERE id=$1",
    [req.session.userId]
  );

  if (!result.rows[0]) {
    return res.status(401).json({
      error: "Sesión inválida"
    });
  }

  req.user = result.rows[0];
  next();
}

function member(req, res, next) {
  const user = req.user;

  if (user.role === "admin") return next();

  if (!["trialing", "active"].includes(
    user.subscription_status
  )) {
    return res.status(403).json({
      error: "Necesitas una membresía activa"
    });
  }

  if (
    user.subscription_status === "trialing" &&
    user.trial_end &&
    new Date(user.trial_end) < new Date()
  ) {
    return res.status(403).json({
      error: "Tu período de prueba terminó"
    });
  }

  next();
}

function admin(req, res, next) {
  if (req.user.role !== "admin") {
    return res.status(403).json({
      error: "Acceso exclusivo para administradores"
    });
  }

  next();
}

// REGISTRO
app.post("/api/register", async (req, res) => {
  try {
    const email = String(req.body.email || "")
      .trim()
      .toLowerCase();

    const password = String(req.body.password || "");

    if (
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      password.length < 8
    ) {
      return res.status(400).json({
        error: "Email válido y contraseña de 8 caracteres mínimo"
      });
    }

    const hash = await bcrypt.hash(password, 12);

    const result = await pool.query(
      `INSERT INTO users(email,password_hash)
       VALUES($1,$2) RETURNING id,email,role`,
      [email, hash]
    );

    req.session.userId = result.rows[0].id;

    res.json({ user: result.rows[0] });

  } catch (error) {
    res.status(400).json({
      error: "No se pudo crear la cuenta"
    });
  }
});

// LOGIN
app.post("/api/login", async (req, res) => {
  const email = String(req.body.email || "")
    .trim()
    .toLowerCase();

  const result = await pool.query(
    "SELECT * FROM users WHERE email=$1",
    [email]
  );

  const user = result.rows[0];

  if (
    !user ||
    !await bcrypt.compare(
      String(req.body.password || ""),
      user.password_hash
    )
  ) {
    return res.status(401).json({
      error: "Credenciales incorrectas"
    });
  }

  req.session.userId = user.id;

  res.json({
    user: {
      id: user.id,
      email: user.email,
      role: user.role
    }
  });
});

// USUARIO ACTUAL
app.get("/api/me", auth, async (req, res) => {
  const saved = await pool.query(
    `SELECT b.* FROM books b
     JOIN saved_books s ON s.book_id=b.id
     WHERE s.user_id=$1`,
    [req.user.id]
  );

  res.json({
    user: {
      id: req.user.id,
      email: req.user.email,
      role: req.user.role,
      status: req.user.subscription_status,
      trialEnd: req.user.trial_end,
      cancelAtPeriodEnd: req.user.cancel_at_period_end
    },
    saved: saved.rows
  });
});

// STRIPE CHECKOUT: COBRO INICIAL DE 1 CENTAVO
app.post("/api/checkout", auth, async (req, res) => {
  try {
    if (
      ["trialing", "active"].includes(
        req.user.subscription_status
      )
    ) {
      return res.status(409).json({
        error: "Ya tienes una membresía"
      });
    }

    let customer;

    if (req.user.stripe_customer_id) {
      customer = await stripe.customers.retrieve(
        req.user.stripe_customer_id
      );
    } else {
      customer = await stripe.customers.create({
        email: req.user.email,
        metadata: {
          userId: String(req.user.id)
        }
      });

      await pool.query(
        "UPDATE users SET stripe_customer_id=$1 WHERE id=$2",
        [customer.id, req.user.id]
      );
    }

    const checkout = await stripe.checkout.sessions.create({
      mode: "payment",
      customer: customer.id,
      payment_method_types: ["card"],

      line_items: [{
        price_data: {
          currency: "usd",
          unit_amount: 1,
          product_data: {
            name: "Verificación Biblioteca Libre",
            description:
              "$0.01 hoy, 30 días de prueba y luego $1 USD/mes"
          }
        },
        quantity: 1
      }],

      payment_intent_data: {
        setup_future_usage: "off_session",
        metadata: {
          userId: String(req.user.id)
        }
      },

      metadata: {
        userId: String(req.user.id)
      },

      success_url: BASE_URL + "/?payment=success",
      cancel_url: BASE_URL + "/?payment=cancelled"
    });

    res.json({ url: checkout.url });

  } catch (error) {
    console.error(error);

    res.status(500).json({
      error: "No se pudo iniciar el pago"
    });
  }
});

// CATÁLOGO
app.get("/api/books", auth, member, async (req, res) => {
  const q = String(req.query.q || "");
  const category = String(req.query.category || "");

  const result = await pool.query(
    `SELECT * FROM books
     WHERE ($1='' OR title ILIKE $2 OR author ILIKE $2)
     AND ($3='' OR category=$3)
     ORDER BY id DESC`,
    [q, `%${q}%`, category]
  );

  res.json(result.rows);
});

// GUARDAR LIBRO
app.post("/api/books/:id/save", auth, member, async (req, res) => {
  await pool.query(
    `INSERT INTO saved_books(user_id,book_id)
     VALUES($1,$2) ON CONFLICT DO NOTHING`,
    [req.user.id, req.params.id]
  );

  res.json({ ok: true });
});

// DESCARGAR PDF
app.get(
  "/api/books/:id/download",
  auth,
  member,
  async (req, res) => {
    const result = await pool.query(
      "SELECT title,pdf_path FROM books WHERE id=$1",
      [req.params.id]
    );

    const book = result.rows[0];

    if (!book || !book.pdf_path) {
      return res.status(404).json({
        error: "PDF no disponible"
      });
    }

    res.download(
      path.join(__dirname, book.pdf_path),
      `${book.title}.pdf`
    );
  }
);

// SUBIR LIBROS
app.post(
  "/api/admin/books",
  auth,
  admin,
  upload.fields([
    { name: "cover", maxCount: 1 },
    { name: "pdf", maxCount: 1 }
  ]),
  async (req, res) => {
    const { title, author, description, category } = req.body;

    if (!title || !author || !category || !req.files?.pdf?.[0]) {
      return res.status(400).json({
        error: "Faltan datos o el archivo PDF"
      });
    }

    const cover = req.files.cover?.[0];
    const pdf = req.files.pdf[0];

    if (!pdf.originalname.toLowerCase().endsWith(".pdf")) {
      return res.status(400).json({
        error: "El archivo debe ser PDF"
      });
    }

    const result = await pool.query(
      `INSERT INTO books
       (title,author,description,category,cover_path,pdf_path)
       VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,
      [
        title,
        author,
        description || "",
        category,
        cover ? `uploads/${cover.filename}` : null,
        `uploads/${pdf.filename}`
      ]
    );

    res.json(result.rows[0]);
  }
);

// CANCELAR RENOVACIÓN
app.post("/api/cancel", auth, async (req, res) => {
  if (!req.user.stripe_subscription_id) {
    return res.status(400).json({
      error: "No hay suscripción activa"
    });
  }

  const subscription =
    await stripe.subscriptions.update(
      req.user.stripe_subscription_id,
      { cancel_at_period_end: true }
    );

  await pool.query(
    "UPDATE users SET cancel_at_period_end=true WHERE id=$1",
    [req.user.id]
  );

  res.json({
    ok: true,
    cancelAt: subscription.current_period_end
  });
});

app.post("/api/logout", (req, res) => {
  req.session.destroy(() => {
    res.json({ ok: true });
  });
});

initializeDatabase().then(() => {
  app.listen(PORT, () => {
    console.log(`Biblioteca Libre: ${PORT}`);
  });
}).catch(console.error);
