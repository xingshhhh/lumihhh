/* Lumi Service Worker：缓存主页，添加到主屏幕后可离线打开；并接收 Web Push */
var CACHE = "lumi-v4";
var ASSETS = ["./", "./index.html", "./icon.svg", "./icon-180.png", "./icon-192.png", "./icon-512.png", "./manifest.webmanifest"];

self.addEventListener("install", function (e) {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(ASSETS).catch(function () {}); }));
});

self.addEventListener("activate", function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (k) { return k === CACHE ? null : caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

/* 网络优先，失败回缓存：保证更新及时，离线也能用 */
self.addEventListener("fetch", function (e) {
  if (e.request.method !== "GET") return;
  var url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;      // 跨源（模型 API）不拦
  if (url.pathname.indexOf("/api/") === 0) return;      // 云函数中转不缓存
  e.respondWith(
    fetch(e.request).then(function (res) {
      var copy = res.clone();
      caches.open(CACHE).then(function (c) { c.put(e.request, copy); });
      return res;
    }).catch(function () { return caches.match(e.request).then(function (r) { return r || caches.match("./index.html"); }); })
  );
});

/* ---- Web Push：收到推送就弹通知（关掉页面/后台也能收到）---- */
self.addEventListener("push", function (e) {
  var data = { title: "Lumi", body: "TA 在等你回消息呢" };
  try { if (e.data) data = Object.assign(data, e.data.json()); } catch (err) {
    try { if (e.data) data.body = e.data.text(); } catch (e2) {}
  }
  e.waitUntil(self.registration.showNotification(data.title || "Lumi", {
    body: data.body || "TA 在等你回消息呢",
    icon: "./icon-192.png",
    badge: "./icon-192.png",
    tag: data.tag || "lumi-waiting",
    renotify: true,
    data: { url: data.url || "./" },
    vibrate: [120, 60, 120]
  }));
});

/* 点通知 → 打开/聚焦应用，并告诉页面"用户回来了" */
self.addEventListener("notificationclick", function (e) {
  e.notification.close();
  var target = (e.notification.data && e.notification.data.url) || "./";
  e.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {
      for (var i = 0; i < list.length; i++) {
        if (list[i].url.indexOf(self.location.origin) === 0 && "focus" in list[i]) {
          return list[i].focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(target);
    })
  );
});
