// 購入者アカウント：ログイン状態の保持、ヘッダーのリンク、お気に入りボタン
(function () {
  var TOKEN_KEY = "tsudoi-token";
  var favorites = { products: [], shops: [] };
  var currentUser = null;

  function token() { return localStorage.getItem(TOKEN_KEY) || ""; }
  function headers() {
    return { "Content-Type": "application/json", "Authorization": "Bearer " + token() };
  }
  function isFavorite(type, shopSlug, productId) {
    if (type === "shop") return favorites.shops.indexOf(shopSlug) >= 0;
    return favorites.products.some(function (f) { return f.shopSlug === shopSlug && f.productId === Number(productId); });
  }
  function paintHeart(btn) {
    var active = isFavorite(btn.dataset.favType, btn.dataset.shopSlug, btn.dataset.productId);
    btn.textContent = active ? "♥" : "♡";
    btn.style.color = active ? "#e63b2e" : "#6f6257";
    btn.setAttribute("aria-label", active ? "お気に入りから外す" : "お気に入りに追加");
  }
  function refreshHearts() {
    document.querySelectorAll(".fav-heart").forEach(paintHeart);
  }
  function makeHeart(type, shopSlug, productId) {
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "fav-heart";
    btn.dataset.favType = type;
    btn.dataset.shopSlug = shopSlug;
    if (productId !== undefined) btn.dataset.productId = productId;
    paintHeart(btn);
    btn.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (!token()) { window.location.href = "mypage.html"; return; }
      fetch("/api/auth/favorites/toggle", {
        method: "POST", headers: headers(),
        body: JSON.stringify({ type: type, shopSlug: shopSlug, productId: productId })
      }).then(function (r) { return r.json(); }).then(function (d) {
        if (d.ok) { favorites = d.favorites; refreshHearts(); }
        else if (d.error) alert(d.error);
      }).catch(function () { alert("接続できませんでした"); });
    });
    return btn;
  }

  // ヘッダーにログイン／マイページのリンクを足す
  var nav = document.querySelector(".site-header nav");
  if (nav) {
    var a = document.createElement("a");
    a.href = "mypage.html";
    a.id = "auth-nav-link";
    a.textContent = token() ? "マイページ" : "ログイン・会員登録";
    nav.appendChild(a);
  }

  if (token()) {
    fetch("/api/auth/me", { headers: headers() })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (d && d.user) {
          currentUser = d.user;
          favorites = d.user.favorites || { products: [], shops: [] };
          refreshHearts();
        } else {
          localStorage.removeItem(TOKEN_KEY);
          var link = document.getElementById("auth-nav-link");
          if (link) link.textContent = "ログイン・会員登録";
        }
      })
      .catch(function () {});
  }

  window.tsudoiAuth = {
    token: token,
    headers: headers,
    makeHeart: makeHeart,
    user: function () { return currentUser; }
  };
})();
