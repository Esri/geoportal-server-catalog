/* See the NOTICE file distributed with
 * this work for additional information regarding copyright ownership.
 * Esri Inc. licenses this file to You under the Apache License, Version 2.0
 * (the "License"); you may not use this file except in compliance with
 * the License.  You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
define(["dojo/_base/declare",
        "dojo/_base/lang",
        "../gs/widget/util",
        "esri4/layers/VectorTileLayer",],
function(declare, lang, util,VectorTileLayer) {
  
  /*
    type 
      ArcGIS - FeatureServer MapServer ImageServer VectorTileServer StreamServer
      WMS
      WMTS - 
      WFS - 
      KML
      GeoRSS
      CSV
   */
  
  /*
    http://services.arcgis.com/P3ePLMYs2RVChkJx/arcgis/rest/services/World_Cities/FeatureServer/0
    http://services.arcgisonline.com/ArcGIS/rest/services/Demographics/USA_Tapestry/MapServer
    http://imagery.arcgisonline.com/ArcGIS/rest/services/LandsatGLS/VegetationAnalysis/ImageServer
  
    http://mesonet.agron.iastate.edu/cgi-bin/wms/nexrad/n0r.cgi?service=WMS&request=GetCapabilities
    http://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_month_age_animated.kml
    http://www.gdacs.org/xml/rss.xml
    http://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_week.csv
  
    http://services2.arcgis.com/NZMqCJwY3kMjFOqf/arcgis/rest/services/Metro/FeatureServer
    http://services2.arcgis.com/NZMqCJwY3kMjFOqf/arcgis/rest/services/Metro/FeatureServer/8
    http://maps7.arcgisonline.com/arcgis/rest/services/USDA_USFS_2014_Wildfire_Hazard_Potential/MapServer
    http://services.arcgisonline.com/ArcGIS/rest/services/Demographics/USA_Tapestry/MapServer (tiles)
    http://imagery.arcgisonline.com/ArcGIS/rest/services/LandsatGLS/VegetationAnalysis/ImageServer
    https://geoeventsample3.esri.com:6443/arcgis/rest/services/SeattleBus/StreamServer
  
    http://basemaps.arcgis.com/arcgis/rest/services/World_Basemap/VectorTileServer
    http://basemaps.arcgis.com/arcgis/rest/services/World_Basemap/VectorTileServer/resources/styles/root.json
    http://geodesign.maps.arcgis.com/sharing/rest/content/items/bdf1eec3fa79456c8c7c2bb62f86dade/resources/styles/root.json
  
    http://suite.opengeo.org/geoserver/wfs?request=GetCapabilities&service=WFS&version=1.1.0
    http://v2.suite.opengeo.org/geoserver/gwc/service/wmts?request=GetCapabilities&service=WMTS&version=1.0.0
    http://www.ndbc.noaa.gov/kml/marineobs_as_kml.php
   */
  
  return declare(null, {
    
    type: null,
    url: null,
    
    constructor: function(args) {
      lang.mixin(this,args);
    },

    checkUrl: function(url,item) {
      var endsWith = function(v,sfx) {
        return (v.indexOf(sfx,(v.length-sfx.length)) !== -1);
      };
      
      var lc, type = null;	  
      if (typeof url === "string" && 
          (url.indexOf("http://") === 0 || url.indexOf("https://") === 0)) {
        lc = url.toLowerCase();
        if (lc.indexOf("?service=") > 0 || lc.indexOf("&service=") > 0) {
          if (lc.indexOf("?service=wms") > 0 || lc.indexOf("&service=wms") > 0) {
            type = "WMS";
          } else if (lc.indexOf("?service=wmts") > 0 || lc.indexOf("&service=wmts") > 0) {
            type = "WMTS";
          } else if (lc.indexOf("?service=wfs") > 0 || lc.indexOf("&service=wfs") > 0) {
            type = "WFS";
          } else if (lc.indexOf("?service=wcs") > 0 || lc.indexOf("&service=wcs") > 0) {
          }
        } else if (lc.indexOf("/com.esri.wms.esrimap") !== -1) {
          type = "WMS";
        } else if (lc.indexOf("/mapserver/wmts") !== -1) {
          type = "WMTS";
        } else if (lc.indexOf("/mapserver/wmsserver") !== -1) {
          type = "WMS";
        }
        else if (lc.indexOf("/rest/services") > 0) {
          if ((lc.indexOf("/mapserver") > 0) && (lc.indexOf("/mapserver/wmts") <0)) {
            type = "MapServer";
          } else if (lc.indexOf("/featureserver") > 0) {
            type = "FeatureServer";
          } else if (lc.indexOf("/imageserver") > 0) {
            if (endsWith(lc,"/imageserver")) type = "ImageServer";
          } else if (lc.indexOf("/streamserver") > 0) {
            type = "StreamServer";
          } else if (lc.indexOf("/vectortileserver") > 0 || 
              lc.indexOf("/resources/styles/root.json") > 0) {
              type = "VectorTileServer";            
          }
        } else if (lc.indexOf("/wms.axd/") > 0) {
          type = "WMS";
        } else if (lc.indexOf("/wmts.axd/") > 0) {
          type = "WMTS";
        } else if (lc.indexOf("/wfs.axd/") > 0) {
          type = "WFS";
        }
        if (type === null) {
          if (endsWith(lc,".kml") || endsWith(lc,".kmz") || endsWith(lc,"kml.php") ||
              lc.indexOf("?f=kml") > 0 || lc.indexOf("&f=kml") > 0 ||  lc.indexOf("?format=kml") > 0 ||
              lc.indexOf("?f=kmz") > 0 || lc.indexOf("&f=kmz") > 0 || lc.indexOf("?format=kmz") > 0
              || lc.indexOf("&format=kml") > 0 || lc.indexOf("&format=kmz") > 0){
            type = "KML";
          } else if (endsWith(lc,".csv") || lc.indexOf("f=kml") > 0) {
            type = "CSV";
          } else if (endsWith(lc,".xml") &&
            (lc.indexOf("rss") > 0 || lc.indexOf("georss") > 0)) { 
            type = "GeoRSS";
          } else if (endsWith(lc,".zip")) { 
            type = "Shapefile";
          }else if ((lc.endsWith(".tiff")) || (lc.endsWith(".tif"))) {
			  type = "ImageryTileLayer";
		  }else if (lc.indexOf("ogcfeatureserver")>-1) {
            type = "OGCFeatureServer";  
          }
		  //Portal item type
            else if ((item && item.type_s) || (item && item._source &&item._source.type_s)) {
				var itemType = item.type_s || item._source &&item._source.type_s;
          	  type = util.readItemServiceType(itemType);
            }  
		  //check for parquet file
		  else if(this.isParquet(url)){
			type = "Parquet";
		 }
		  
          
        }
      }

      this.type = type;
      this.url = url;
    }, 

  isParquet:async function (lc,url) {
	if (typeof lc !== "string") {
	      return false;
	    }
	    if (lc.indexOf("item.html") > -1) {
	      return false;
	    }
	    if (lc.endsWith(".parquet") || lc.indexOf(".parquet?") > -1) {
	      return true;
	    }
	    if (lc.endsWith(".gzip.parquet") || lc.indexOf(".gzip.parquet?") > -1) {
	      return true;
	    }	    
	    
	    // ArcGIS item detail pages are HTML and not parquet data endpoints.
	    if (typeof url === "string" && url.toLowerCase().indexOf("item.html") > -1) {
	      return false;
	    }
/*    try {
      const res = await fetch(url, {
        headers: { Range: "bytes=0-3" }
      });
      if (!res || !res.ok) {
        return false;
      }
	
      const buf = await res.arrayBuffer();
      if (!buf || buf.byteLength < 4) {
        return false;
      }
	
      const bytes = new Uint8Array(buf, 0, 4);
      const signature = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
      return signature === "PAR1";
    } catch (ex) {
      // Keep service detection flow alive when parquet probing fails.
      return false;
    }*/
  },
	
    isSet: function() {
      if (typeof this.type === "string" && this.type.length > 0) {
        if (typeof this.url === "string" && this.url.length > 0) {
          return true;
        }
      }
      return false;
    }
    
  });

});