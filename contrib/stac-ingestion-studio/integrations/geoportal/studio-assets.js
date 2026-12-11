define([
  "app/context/AppUser", "esri4/identity/IdentityManager", "dojo/topic", "app/context/app-topics", "module"
], function(AppUser, identityManager, topic, topics, module) {
  "use strict";
  var pending = null, signingOut = false, renewal, renewAt = 0;
  var context = new URL("../", new URL(module.uri, window.location.href));
  // The installed module lives at <Geoportal context>/custom/studio-assets.js.
  var prefix = context.pathname + "studio-assets/";
  var endpoint = prefix + "session";
  function isAsset(value) {
    var url = new URL(value, window.location.href);
    return url.origin === window.location.origin && url.pathname.indexOf(prefix + "imagery/") === 0;
  }
  function refreshImages(clear) {
    if (!clear && signingOut) return;
    document.querySelectorAll("img[src], img[data-studio-asset-src]").forEach(function(image) {
      var src = image.getAttribute("src") || image.dataset.studioAssetSrc;
      if (src && isAsset(src)) {
        image.removeAttribute("src");
        if (clear) image.dataset.studioAssetSrc = src;
        else { delete image.dataset.studioAssetSrc; image.src = src; }
      }
    });
  }
  function establish() {
    if (signingOut) return Promise.reject(new Error("Geoportal sign-out is in progress."));
    if (pending) return pending;
    var ctx = window.AppContext;
    var user = ctx && ctx.appUser;
    var oauth = ctx && ctx.geoportal && ctx.geoportal.arcgisOAuth;
    var credential = oauth && identityManager.findCredential(oauth.portalUrl + "/sharing");
    if (!user || !user.isSignedIn() || !credential || !credential.token) {
      return Promise.reject(new Error("Sign in through Geoportal before opening private assets."));
    }
    pending = fetch(endpoint, {
      method: "POST", credentials: "same-origin", redirect: "error", cache: "no-store",
      headers: { Authorization: "Bearer " + credential.token, "X-Geoportal-Assets": "1" }
    }).then(function(response) {
      if (!response.ok) throw new Error("Private asset access could not be verified. Check Geoportal sign-in and group access.");
      return response.json();
    }).then(function(session) {
      if (!Number.isInteger(session.expiresIn) || session.expiresIn < 30 || session.expiresIn > 300)
        throw new Error("Geoportal returned an invalid private asset session lifetime.");
      if (signingOut) return;
      window.clearTimeout(renewal);
      var delay = (session.expiresIn - 15) * 1000;
      renewAt = Date.now() + delay;
      renewal = window.setTimeout(renewIfVisible, delay);
    }).finally(function() { pending = null; });
    return pending;
  }
  function report(error) { window.alert(error.message); }
  function renewIfVisible() {
    if (document.hidden || signingOut || !renewAt || Date.now() < renewAt ||
      !window.AppContext.appUser.isSignedIn()) return;
    establish().then(function() { refreshImages(false); }).catch(report);
  }
  document.addEventListener("visibilitychange", renewIfVisible);
  var started = AppUser.prototype.whenAppStarted;
  AppUser.prototype.whenAppStarted = function() {
    return started.apply(this, arguments).then(function(result) {
      if (window.AppContext.appUser.isSignedIn()) {
        return establish().then(function() { refreshImages(false); }).catch(report).then(function() { return result; });
      }
      return result;
    });
  };
  topic.subscribe(topics.SignedIn, function() {
    if (signingOut) return;
    establish().then(function() { refreshImages(false); }).catch(report);
  });
  var signOut = AppUser.prototype.signOut;
  AppUser.prototype.signOut = function() {
    var self = this, args = arguments;
    signingOut = true;
    renewAt = 0;
    window.clearTimeout(renewal);
    refreshImages(true);
    // Let any in-flight bootstrap finish before revoking its cookie/session.
    return Promise.resolve(pending).catch(function() {}).then(function() {
      return fetch(endpoint, { method: "DELETE", credentials: "same-origin", redirect: "error",
        headers: { "X-Geoportal-Assets": "1" } });
    }).then(function(response) {
      if (!response.ok) throw new Error("Private asset sign-out failed. Retry sign-out before leaving Geoportal.");
      return Promise.resolve(signOut.apply(self, args)).then(function(result) {
        signingOut = false;
        return result;
      });
    }).catch(function(error) { signingOut = false; report(error); });
  };
  document.addEventListener("click", function(event) {
    var link = event.target.closest && event.target.closest("a[href]");
    if (!link || !isAsset(link.href) || event.button !== 0 || event.defaultPrevented) return;
    event.preventDefault();
    var href = link.href;
    var popup = (link.target === "_blank" || event.ctrlKey || event.metaKey || event.shiftKey)
      ? window.open("about:blank", "_blank") : null;
    if (popup) popup.opener = null;
    establish().then(function() {
      if (signingOut) throw new Error("Geoportal sign-out is in progress.");
      if (popup) popup.location.replace(href);
      else if (link.target === "_blank") throw new Error("Allow Geoportal to open the asset in a new tab.");
      else window.location.assign(href);
    }).catch(function(error) {
      if (popup) popup.close();
      report(error);
    });
  }, true);
  return { establish: establish };
});
