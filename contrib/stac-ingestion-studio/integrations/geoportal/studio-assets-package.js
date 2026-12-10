(function() {
  "use strict";
  var script = document.currentScript;
  if (!script || !script.src) throw new Error("Geoportal custom package must load from a script element.");
  require({
    packages: [{ name: "custom", location: new URL(".", script.src).href }]
  });
})();
