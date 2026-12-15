// レイアウト：ヘッダー検索窓、PC左サイドバー（カテゴリ・フロア・ショップ）、スマホ下部タブ
(function () {
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
    });
  }

  // ヘッダーに商品検索窓
  var header = document.querySelector(".site-header");
  if (header && !document.getElementById("header-search")) {
    var form = document.createElement("form");
    form.className = "header-search";
    form.innerHTML = '<input id="header-search" type="search" placeholder="商品・お店を検索" aria-label="商品・お店を検索">';
    var currentQ = new URLSearchParams(window.location.search).get("q");
    if (currentQ) form.querySelector("input").value = currentQ;
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      var q = document.getElementById("header-search").value.trim();
      var floorGuideSearch = document.getElementById("search-input");
      if (floorGuideSearch) {
        floorGuideSearch.value = q;
        floorGuideSearch.dispatchEvent(new Event("input", { bubbles: true }));
        history.replaceState(null, "", "index.html" + (q ? "?q=" + encodeURIComponent(q) : "") + "#shops");
        document.getElementById("shops").scrollIntoView({ behavior: "smooth" });
      } else {
        window.location.href = "index.html" + (q ? "?q=" + encodeURIComponent(q) : "") + "#shops";
      }
    });
    var nav = header.querySelector("nav");
    if (nav) header.insertBefore(form, nav); else header.appendChild(form);
  }

  // 左サイドバー（PC）
  document.body.classList.add("has-sidebar");
  var sidebar = document.createElement("aside");
  sidebar.className = "sidebar";
  sidebar.innerHTML =
    '<a class="sidebar-logo" href="index.html"><span class="logo-symbol" aria-hidden="true"><i class="c-red"></i><i class="c-yellow"></i><i class="c-teal"></i></span>つどい百貨店</a>' +
    '<div class="sidebar-logo-sub">TSUDOI DEPARTMENT STORE</div>' +
    '<div class="sidebar-section"><h4>メニュー</h4>' +
    '<a href="index.html">ホーム</a>' +
    '<a href="index.html#events">催事</a>' +
    '<a href="index.html#new-section">新しく並んだもの</a>' +
    '<a href="index.html#ranking-section">人気ランキング</a>' +
    '<a href="mypage.html">お気に入り・マイページ</a>' +
    '<a href="sellers.html">出店のご案内</a>' +
    '<a href="guide.html">出店者ガイド</a></div>' +
    '<div class="sidebar-section"><h4>カテゴリ</h4><div id="sidebar-genres"></div></div>' +
    '<div class="sidebar-section"><h4>価格帯</h4>' +
    '<a href="index.html?price=0-1000#shops">〜¥1,000</a>' +
    '<a href="index.html?price=1000-3000#shops">¥1,000〜¥3,000</a>' +
    '<a href="index.html?price=3000-10000#shops">¥3,000〜¥10,000</a>' +
    '<a href="index.html?price=10000-#shops">¥10,000〜</a></div>' +
    '<div class="sidebar-section"><h4>フロア</h4><div id="sidebar-floors"></div></div>' +
    '<div class="sidebar-section"><h4>ショップ</h4><div id="sidebar-shops"></div></div>' +
    '<div class="sidebar-fee"><strong>出店のご案内</strong><p>作る人の小さな店を募集しています。初期費用・月額0円です。</p><a href="sellers.html">詳しく見る →</a></div>';
  document.body.appendChild(sidebar);

  var FLOORS = ["B1F", "1F", "2F", "3F", "4F", "5F", "RF"];
  fetch("/api/shops").then(function (r) { return r.json(); }).then(function (shops) {
    var genres = [...new Set(shops.map(function (s) { return s.genre; }).filter(Boolean))].sort();
    document.getElementById("sidebar-genres").innerHTML = genres.map(function (g) {
      return '<a href="index.html?genre=' + encodeURIComponent(g) + '#shops">' + esc(g) + "</a>";
    }).join("") || '<span class="sidebar-empty">まだありません</span>';
    document.getElementById("sidebar-floors").innerHTML = FLOORS.map(function (f) {
      var count = shops.filter(function (s) { return s.floor === f; }).length;
      return '<a href="index.html?floor=' + f + '#shops">' + f + "（" + count + "店）</a>";
    }).join("");
    document.getElementById("sidebar-shops").innerHTML = shops.map(function (s) {
      return '<a href="shop.html?slug=' + encodeURIComponent(s.slug) + '">' + esc(s.name) + "</a>";
    }).join("");
  }).catch(function () {});

  // スマホ下部タブ
  var tabbar = document.createElement("nav");
  tabbar.className = "bottom-tabs";
  var path = window.location.pathname;
  function tab(href, symbol, label, active) {
    return '<a href="' + href + '"' + (active ? ' class="active"' : "") + '><span class="tab-symbol">' + symbol + "</span>" + label + "</a>";
  }
  var onMyPage = /mypage\.html$/.test(path);
  var favoritesActive = onMyPage && window.location.hash === "#favorites";
  tabbar.innerHTML =
    tab("index.html", "⌂", "ホーム", /index\.html$|\/$/.test(path)) +
    tab("mypage.html#favorites", "♥", "お気に入り", favoritesActive) +
    tab("index.html?focus=search#shops", "⌕", "探す", false) +
    tab("index.html#ranking-section", "♛", "ランキング", false) +
    tab("mypage.html", "☺", "マイページ", onMyPage && !favoritesActive);
  window.addEventListener("hashchange", function () {
    if (!/mypage\.html$/.test(window.location.pathname)) return;
    var fav = window.location.hash === "#favorites";
    var links = tabbar.querySelectorAll("a");
    links[1].classList.toggle("active", fav);
    links[4].classList.toggle("active", !fav);
  });
  document.body.appendChild(tabbar);
})();
