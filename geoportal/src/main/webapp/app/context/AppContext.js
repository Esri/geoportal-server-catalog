define(["dojo/_base/declare",
        "dojo/_base/lang",
        "dojo/Deferred",
        "dojo/request",
        "app/context/AppUser"],
function(declare, lang, Deferred, dojoRequest, AppUser) {

  /**
   * Recursively Object.freeze() an object graph so that none of its own
   * enumerable properties (nor nested objects/arrays) can be reassigned or
   * mutated afterwards - e.g. from the browser's developer tools console.
   * @param {*} obj the value to freeze (no-op for non-objects)
   * @returns {*} the same value, frozen
   */
  function deepFreeze(obj) {
    if (!obj || typeof obj !== "object" || Object.isFrozen(obj)) return obj;
    Object.getOwnPropertyNames(obj).forEach(function(key) {
      var value = obj[key];
      if (value && typeof value === "object") deepFreeze(value);
    });
    return Object.freeze(obj);
  }

  var oThisClass = declare(null, {

    appConfig: {},
    appUser: null,
    geoportal: null,
    session: null,

    constructor: function (args) {
      lang.mixin(this, args);
      this.appUser = new AppUser();
    },

    /**
     * Fetch the server-managed application configuration (GET /rest/app-config,
     * backed by config/config.properties "appui.*" entries) into this.appConfig.
     * Resolves once this.appConfig is ready to use, so that code such as
     * AppContext.appConfig.searchResults.numPerPage keeps working unchanged.
     * <p>
     * this.appConfig is deep-frozen and locked down (see _lockAppConfig) as soon
     * as it is received, so that neither individual values nor the top-level
     * reference can be edited/replaced from the browser console afterwards.
     * <p>
     * <b>This is NOT, and can never be, a real security boundary.</b> A user
     * with devtools open can set a breakpoint anywhere in this function (or
     * inside dojo/request itself), edit "serverConfig" while execution is
     * paused, then resume - freezing only locks in whatever value was present
     * at freeze time, it cannot stop the value from being altered beforehand.
     * A user can likewise override fetch/XHR, Object.freeze, or
     * Object.defineProperty before this module even runs, or rewrite the raw
     * HTTP response via the browser's network-override tools. None of this
     * can be prevented by any client-side code, in any language, because the
     * browser is fully controlled by the person using it. Freezing here only
     * guards against the laziest tampering method (typing an assignment into
     * the console after the page has loaded) - it is cheap, harmless
     * defense-in-depth and nothing more.
     * <p>
     * Therefore: every server-side feature that mirrors an "appui.*" flag
     * (allow/adminOnly/etc.) MUST independently re-check config.properties
     * itself (see AppConfigUtil.java) and must NEVER trust anything derived
     * from this object, from request parameters, or from client behavior.
     * @returns {dojo/Deferred}
     */
    loadAppConfig: function() {
      var self = this;
      var dfd = new Deferred();
      var url = "./rest/app-config";
      var info = {handleAs:"json"};
      dojoRequest.get(url,info).then(function(serverConfig){
        self._lockAppConfig(self._applyBasemapOverride(serverConfig || {}));
        dfd.resolve(self.appConfig);
      },function(error){
        console.error("Unable to load /rest/app-config.",error);
        dfd.reject(error);
      });
      return dfd;
    },

    /**
     * Deep-freeze the given config object, then (re)define this.appConfig as a
     * non-writable, non-configurable own property pointing at it, so later
     * attempts such as "AppContext.appConfig.edit.setField.allow = true" or
     * "AppContext.appConfig = {...}" typed into the console silently fail
     * (or throw in strict mode) instead of actually changing anything.
     * @param {Object} cfg the loaded app config
     */
    _lockAppConfig: function(cfg) {
      deepFreeze(cfg);
      try {
        Object.defineProperty(this,"appConfig",{
          value: cfg,
          writable: false,
          configurable: false,
          enumerable: true
        });
      } catch (e) {
        // Property already locked from a prior load - nothing more to do.
        console.warn("Unable to lock AppContext.appConfig.",e);
      }
    },

    /**
     * Resolve a custom (e.g. locally hosted) basemap. ArcGIS JS 4.x has no
     * registry of named basemaps, so "geoportalCustom" (or a basemap given as a
     * service URL) is translated to searchMap.basemapUrl with searchMap.basemap
     * removed. The map panels (SpatialFilter, MapPanel, CollectionsPanel) then
     * add basemapUrl as a TileLayer (isTiled=true) or MapImageLayer.
     * Runs before the config is frozen.
     */
    _applyBasemapOverride: function(cfg) {
      cfg = cfg || this.appConfig;
      var sm = cfg && cfg.searchMap;
      if (!sm) return cfg;
      var isUrl = function(s) {
        return typeof s === "string" && /^(https?:)?\/\//i.test(s.trim());
      };
      var basemap = typeof sm.basemap === "string" ? sm.basemap.trim() : "";
      if (isUrl(basemap)) {
        sm.basemapUrl = basemap;
        delete sm.basemap;
      } else if (basemap === "geoportalCustom") {
        if (isUrl(sm.basemapUrl)) {
          sm.basemapUrl = sm.basemapUrl.trim();
          delete sm.basemap;
        } else {
          console.warn("searchMap.basemap is 'geoportalCustom' but searchMap.basemapUrl is not a valid URL; using 'topo-vector'.");
          sm.basemap = "topo-vector";
          delete sm.basemapUrl;
        }
      }

      // 3D (SceneView) basemap: same convention using threeDBasemap,
      // threeDBasemapUrl and threeDIsTiled. For "geoportalCustom" without a
      // threeDBasemapUrl, the 2D basemapUrl/isTiled values are reused.
      var b3 = typeof sm.threeDBasemap === "string" ? sm.threeDBasemap.trim() : "";
      if (isUrl(b3)) {
        sm.threeDBasemapUrl = b3;
        delete sm.threeDBasemap;
      } else if (b3 === "geoportalCustom") {
        if (!isUrl(sm.threeDBasemapUrl) && isUrl(sm.basemapUrl)) {
          sm.threeDBasemapUrl = sm.basemapUrl;
          if (typeof sm.threeDIsTiled === "undefined") sm.threeDIsTiled = sm.isTiled;
        }
        if (isUrl(sm.threeDBasemapUrl)) {
          sm.threeDBasemapUrl = sm.threeDBasemapUrl.trim();
          delete sm.threeDBasemap;
        } else {
          console.warn("searchMap.threeDBasemap is 'geoportalCustom' but no valid URL is configured; using 'streets-vector'.");
          sm.threeDBasemap = "streets-vector";
          delete sm.threeDBasemapUrl;
        }
      }
      return cfg;
    }
  });

  return oThisClass;
});

