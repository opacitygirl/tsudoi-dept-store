// 応援チップ（店主70％・運営30％）
(function () {
  window.tsudoiTip = {
    mount: function (el, shopSlug, shopName) {
      if (!el) return;
      el.innerHTML =
        '<div class="tip-box">' +
          '<h3>このお店を応援する</h3>' +
          '<p>応援チップは、店主70％・百貨店の運営30％で分け合います。運営手数料を取らない代わりに、場を続ける力になります。</p>' +
          '<div class="tip-amounts">' +
            [300, 500, 1000].map(function (n) {
              return '<button type="button" class="tip-amount" data-amount="' + n + '">' + n.toLocaleString("ja-JP") + '円</button>';
            }).join("") +
            '<input type="number" class="tip-custom" min="100" max="100000" step="100" placeholder="自由入力（円）">' +
          '</div>' +
          '<input type="text" class="tip-name" maxlength="50" placeholder="お名前（任意・匿名OK）">' +
          '<textarea class="tip-message" maxlength="400" rows="2" placeholder="応援メッセージ（任意）"></textarea>' +
          '<button type="button" class="btn tip-submit">応援チップを送る</button>' +
          '<p class="msg tip-msg"></p>' +
        '</div>';
      let amount = 500;
      const buttons = el.querySelectorAll(".tip-amount");
      const custom = el.querySelector(".tip-custom");
      function paint() {
        buttons.forEach(function (b) { b.classList.toggle("active", Number(b.dataset.amount) === amount); });
      }
      buttons.forEach(function (b) {
        b.addEventListener("click", function () { amount = Number(b.dataset.amount); custom.value = ""; paint(); });
      });
      custom.addEventListener("input", function () { amount = Math.floor(Number(custom.value) || 0); paint(); });
      paint();
      if (new URLSearchParams(window.location.search).get("tip") === "thanks") {
        const m = el.querySelector(".tip-msg");
        m.className = "msg ok tip-msg";
        m.textContent = "応援ありがとうございました！";
      }
      el.querySelector(".tip-submit").addEventListener("click", function () {
        const msg = el.querySelector(".tip-msg");
        if (!amount || amount < 100 || amount > 100000) {
          msg.className = "msg error tip-msg";
          msg.textContent = "チップは100円から100,000円までです。";
          return;
        }
        msg.className = "msg tip-msg";
        msg.textContent = "決済画面へ移動しています…";
        fetch("/api/shops/" + encodeURIComponent(shopSlug) + "/tip", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            amount: amount,
            name: el.querySelector(".tip-name").value.trim(),
            message: el.querySelector(".tip-message").value.trim(),
            returnTo: window.location.pathname + window.location.search.replace(/[?&]tip=thanks/, "")
          })
        }).then(function (r) { return r.json(); }).then(function (d) {
          if (d.url) window.location.href = d.url;
          else { msg.className = "msg error tip-msg"; msg.textContent = d.error || "エラーが発生しました"; }
        }).catch(function () {
          msg.className = "msg error tip-msg";
          msg.textContent = "サーバーに接続できませんでした。";
        });
      });
    }
  };
})();
