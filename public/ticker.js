// 流れるお知らせ帯：開催中の催事名を自動で流す
(function () {
  var el = document.getElementById("ticker-inner");
  if (!el) return;
  function setText(parts) {
    var text = parts.join(" ◆ ") + " ◆ ";
    el.textContent = text + text;
  }
  setText(["出店者募集中", "店名も商品も自由", "催事開催中"]);
  fetch("/api/events")
    .then(function (r) { return r.json(); })
    .then(function (events) {
      var parts = events.map(function (e) { return "催事「" + e.title + "」開催中"; });
      parts.push("出店者募集中", "店名も商品も自由");
      setText(parts);
    })
    .catch(function () {});
})();
