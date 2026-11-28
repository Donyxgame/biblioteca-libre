let currentUser = null;
let category = "";
let loginMode = false;

const $ = id => document.getElementById(id);

async function api(url, options = {}) {
  const isForm = options.body instanceof FormData;

  const response = await fetch(url, {
    ...options,
    credentials: "same-origin",
    headers: {
      ...(isForm ? {} : {
        "Content-Type": "application/json"
      }),
      ...(options.headers || {})
    }
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(data.error || "Ha ocurrido un error");
  }

  return data;
}

function escapeHTML(value) {
  return String(value || "").replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[char]);
}

// AUTENTICACIÓN

function openAuth(login = false) {
  loginMode = login;

  $("authTitle").textContent = login
    ? "Inicia sesión"
    : "Crea tu cuenta";

  $("authSubmit").textContent = login
    ? "Iniciar sesión"
    : "Crear cuenta";

  $("switchAuth").innerHTML = login
    ? '¿No tienes cuenta? <a>Regístrate</a>'
    : '¿Ya tienes cuenta? <a>Inicia sesión</a>';

  $("authError").textContent = "";

  $("authModal").classList.remove("hidden");
}

function closeAuth() {
  $("authModal").classList.add("hidden");
}

// CHECKOUT

async function startCheckout() {
  try {
    const data = await api("/api/checkout", {
      method: "POST",
      body: JSON.stringify({})
    });

    if (data.url) {
      window.location.href = data.url;
    }

  } catch (error) {
    alert(error.message);
  }
}

function joinMembership() {
  if (currentUser) {
    startCheckout();
  } else {
    openAuth(false);
  }
}

// SESIÓN

async function refreshSession() {
  try {
    const data = await api("/api/me");

    currentUser = data.user;

    $("loginNav").classList.add("hidden");
    $("joinNav").classList.add("hidden");
    $("accountNav").classList.remove("hidden");

    return data;

  } catch {
    currentUser = null;
    return null;
  }
}

// CARGAR LIBROS

async function loadBooks() {
  try {
    const query = encodeURIComponent(
      $("search").value.trim()
    );

    const cat = encodeURIComponent(category);

    const books = await api(
      `/api/books?q=${query}&category=${cat}`
    );

    if (!books.length) {
      $("books").innerHTML = `
        <div class="empty-state">
          No encontramos libros con esos filtros.
        </div>
      `;
      return;
    }

    $("books").innerHTML = books.map(book => `
      <article class="book-card">

        <div class="book-cover"
          style="${book.cover_path
            ? `background-image:linear-gradient(#0002,#0004),url('/${escapeHTML(book.cover_path)}')`
            : ""}">

          ${book.cover_path ? "" : escapeHTML(book.title)}

        </div>

        <div class="book-info">

          <h3>${escapeHTML(book.title)}</h3>

          <small>
            ${escapeHTML(book.author)}
            · ${escapeHTML(book.category)}
          </small>

          <p>
            ${escapeHTML(book.description)}
          </p>

          <div class="book-buttons">

            <button class="btn btn-gold"
              onclick="saveBook(${Number(book.id)})">
              Guardar
            </button>

            <button class="btn btn-outline"
              onclick="downloadBook(${Number(book.id)})">
              Descargar PDF
            </button>

          </div>

        </div>

      </article>
    `).join("");

  } catch {
    $("books").innerHTML = `
      <div class="empty-state">
        Inicia sesión y activa tu membresía
        para acceder al catálogo.
      </div>
    `;
  }
}

// GUARDAR LIBRO

async function saveBook(id) {
  try {
    await api(`/api/books/${id}/save`, {
      method: "POST",
      body: JSON.stringify({})
    });

    alert("Libro guardado correctamente.");

  } catch (error) {
    alert(error.message);
  }
}

// DESCARGAR LIBRO

function downloadBook(id) {
  window.location.href =
    `/api/books/${encodeURIComponent(id)}/download`;
}

// PANEL DE USUARIO

async function showAccount() {
  try {
    const data = await api("/api/me");

    currentUser = data.user;

    const user = data.user;

    const days = user.trialEnd
      ? Math.max(
          0,
          Math.ceil(
            (new Date(user.trialEnd).getTime() - Date.now())
            / 86400000
          )
        )
      : 0;

    let membershipText = "Membresía no activa";

    if (user.status === "trialing") {
      membershipText = `Te quedan ${days} días gratis`;
    } else if (user.status === "active") {
      membershipText = "Tu membresía está activa";
    } else if (user.status === "past_due") {
      membershipText = "Pago pendiente. Revisa tu método de pago.";
    }

    $("accountInfo").innerHTML = `
      <div class="account-status">

        Email:
        <b>${escapeHTML(user.email)}</b>

        <br>

        Estado:
        <strong>${escapeHTML(user.status)}</strong>

        <br>

        ${membershipText}

        <br>

        Precio:
        $0.01 hoy y luego $1 USD/mes.

      </div>
    `;

    $("savedBooks").innerHTML = data.saved.length
      ? data.saved.map(book => `
          <div class="saved-item">
            ${escapeHTML(book.title)}
            <br>
            <small>${escapeHTML(book.author)}</small>
          </div>
        `).join("")
      : "<p>Todavía no tienes libros guardados.</p>";

    $("cancelSub").classList.toggle(
      "hidden",
      !["trialing", "active"].includes(user.status)
      || user.cancelAtPeriodEnd
    );

    $("accountModal").classList.remove("hidden");

    if (user.role === "admin") {
      $("adminModal").classList.remove("hidden");
    }

  } catch {
    openAuth(true);
  }
}

// CANCELAR SUSCRIPCIÓN

$("cancelSub").onclick = async () => {
  const confirmed = confirm(
    "¿Quieres cancelar la renovación automática?"
  );

  if (!confirmed) return;

  try {
    await api("/api/cancel", {
      method: "POST",
      body: JSON.stringify({})
    });

    alert("La cancelación de la renovación ha sido programada.");

    await showAccount();

  } catch (error) {
    alert(error.message);
  }
};

// REGISTRO Y LOGIN

$("authForm").onsubmit = async event => {
  event.preventDefault();

  try {
    const endpoint = loginMode
      ? "/api/login"
      : "/api/register";

    const data = await api(endpoint, {
      method: "POST",
      body: JSON.stringify({
        email: $("email").value,
        password: $("password").value
      })
    });

    currentUser = data.user;

    closeAuth();

    if (loginMode) {
      await refreshSession();
      await showAccount();
    } else {
      await startCheckout();
    }

  } catch (error) {
    $("authError").textContent = error.message;
  }
};

// CAMBIAR LOGIN / REGISTRO

$("switchAuth").onclick = () => {
  openAuth(!loginMode);
};

// CERRAR SESIÓN

$("logout").onclick = async () => {
  try {
    await api("/api/logout", {
      method: "POST",
      body: JSON.stringify({})
    });

    window.location.reload();

  } catch (error) {
    alert(error.message);
  }
};

// ADMINISTRADOR

$("bookForm").onsubmit = async event => {
  event.preventDefault();

  try {
    const formData = new FormData(event.target);

    const result = await api("/api/admin/books", {
      method: "POST",
      body: formData
    });

    $("adminMsg").textContent =
      `Libro publicado: ${result.title}`;

    event.target.reset();

    await loadBooks();

  } catch (error) {
    $("adminMsg").textContent = error.message;
  }
};

// FILTROS

$("filters").onclick = event => {
  const button = event.target.closest("[data-cat]");

  if (!button) return;

  category = button.dataset.cat;

  document.querySelectorAll(".filter-chip").forEach(chip => {
    chip.classList.toggle("active", chip === button);
  });

  loadBooks();
};

// BUSCADOR

$("searchBtn").onclick = loadBooks;

$("search").onkeydown = event => {
  if (event.key === "Enter") {
    loadBooks();
  }
};

// BOTONES PRINCIPALES

$("heroJoin").onclick = joinMembership;
$("joinNav").onclick = joinMembership;
$("priceJoin").onclick = joinMembership;

$("loginNav").onclick = () => openAuth(true);
$("accountNav").onclick = showAccount;

// CERRAR MODALES

$("closeModal").onclick = closeAuth;

$("closeAccount").onclick = () => {
  $("accountModal").classList.add("hidden");
};

$("closeAdmin").onclick = () => {
  $("adminModal").classList.add("hidden");
};

// MENÚ MÓVIL

$("mobileMenu").onclick = () => {
  document.querySelector(".nav-links").classList.toggle("mobile-open");
};

// RETORNO DE STRIPE

(async function initialize() {

  const params = new URLSearchParams(location.search);

  if (params.get("payment") === "success") {
    alert(
      "Pago recibido. Estamos verificando tu membresía."
    );
  }

  if (params.get("payment") === "cancelled") {
    alert("El pago fue cancelado.");
  }

  await refreshSession();

  // No cargar el catálogo si no hay acceso.
  await loadBooks();

})();
