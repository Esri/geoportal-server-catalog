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
  "dojo/_base/array",
  "dojo/string",
  "dojo/topic",
  "dojo/request/xhr",
  "dojo/on",
  "dojo/query",
  "app/context/app-topics",
  "dojo/dom-style",
  "dojo/dom-class",
  "dojo/dom-construct",
  "dojo/dom-attr",
  "dijit/_WidgetBase",
  "dijit/_TemplatedMixin",
  "dijit/_WidgetsInTemplateMixin",
  "dijit/Tooltip",
  "dijit/TooltipDialog",
  "dijit/popup",
  "dojo/text!./templates/ItemCard.html",
  "dojo/i18n!app/nls/resources",
  "esri4/Map",
  "esri4/views/MapView",
  "esri4/geometry/Extent",
  "esri4/symbols/SimpleFillSymbol",
  "esri4/geometry/Point",
  "esri4/Graphic",
  "esri4/layers/GraphicsLayer",
  "esri4/widgets/Zoom",
  "app/context/AppClient",
  "app/etc/ServiceType",
  "app/etc/util",
  "app/common/ConfirmationDialog",
  "app/content/ChangeOwner",
  "app/content/DeleteItems",
  "app/content/MetadataEditor",
  "app/context/metadata-editor",
  "app/content/SetAccess",
  "app/content/SetApprovalStatus",
  "app/content/SetCollections",
  "app/content/SetField",
  "app/content/UploadMetadata",
  "app/preview/PreviewUtil",
  "app/preview/PreviewPane",
  "app/search/ItemData",
  "app/search/ItemHtml"
], 
function(declare, lang, array, string, topic, xhr, on,dojoQuery, appTopics, domStyle, domClass, domConstruct,domAttr,
  _WidgetBase, _TemplatedMixin, _WidgetsInTemplateMixin, Tooltip, TooltipDialog, popup,
  template, i18n, Map,MapView, Extent, SimpleFillSymbol, Point, Graphic, GraphicsLayer,Zoom, AppClient, ServiceType, util, 
  ConfirmationDialog, ChangeOwner, DeleteItems, MetadataEditor, gxeConfig, SetAccess, SetApprovalStatus, 
  SetCollections, SetField, UploadMetadata, PreviewUtil, PreviewPane, ItemData, ItemHtml) {
  
  var oThisClass = declare([_WidgetBase, _TemplatedMixin, _WidgetsInTemplateMixin], {

    i18n: i18n,
    templateString: template,

    isItemCard: true,
    item: null,
    itemsNode: null,
    searchPane: null,

    allowedServices: {
      "featureserver":"agsfeatureserver",
      "imageserver":"agsimageserver",
      "mapserver":"agsmapserver",
      "csw": "csw",
      "ims": "image",
      "sos": "sos",
      "wcs": "wcs",
      "wfs": "wfs",
      "wms": "wms"
    },

    postCreate: function() {
      this.inherited(arguments);
      var self = this;
      this.own(topic.subscribe(appTopics.ItemOwnerChanged,function(params){
        if (self.item && self.item === params.item) {
          self._renderOwnerAndDate(self.item);
        }
      }));
      this.own(topic.subscribe(appTopics.ItemApprovalStatusChanged,function(params){
        if (self.item && self.item === params.item) {
          self._renderOwnerAndDate(self.item);
        }
      }));
      this.own(topic.subscribe(appTopics.ItemAccessChanged,function(params){
        if (self.item && self.item === params.item) {
          self._renderOwnerAndDate(self.item);
        }
      }));
    },

    destroy: function() {
        try {
        	this.destroyFootprint();
        } catch(ex) {}
        this.inherited(arguments);
    },
    
	destroyFootprint: function () {
	  if (this.view) {
	    this.view.container = null;   
	    this.view.destroy();
	    this.view = null;
	  }  

	  requestAnimationFrame(() => {
	    if (this.footprintNode) {
	      this.footprintNode.innerHTML = "";
	    }
	  });
	},   	
    render: function(hit) {
      var item = this.item = hit._source;
      item._id = hit._id;
      item.title = this._strip(item.title);
      var links = this._uniqueLinks(item);
      this._renderTitleLink(item._id, item);
      this._renderOwnerAndDate(item);
      util.setNodeText(this.descriptionNode,this._strip(item.description));
      this._renderThumbnail(item);

      this._renderFootprint(item);
      
      this._renderItemLinks(hit._id,item);
      this._renderZoomTo(item);
      //https://github.com/EsriPS/exxonmobil-gsdb/issues/15
      if(AppContext.appConfig.searchResults.showLinks && links.length >0)
    	  this._renderLinksDropdown(item,links);
      this._renderOptionsDropdown(hit._id,item);
      this._renderAddToMap(item,links);     
      this._renderServiceStatus(item);
      this._renderUrlLinks(item);
      this._renderId(item);
    },

    _canEditMetadata: function(item,isOwner,isAdmin,isPublisher) {
      var v;
      if ((isOwner && isPublisher) || isAdmin) {
        v = item.sys_metadatatype_s;
        if (typeof v === "string") {
          if (gxeConfig.editable.geoportalTypes.indexOf(v) !== -1) {
            if (gxeConfig.editable.allowNonGxeDocs) {
              return true;
            }
            v = item.app_editor_s;
            if (typeof v === "string" && v === "gxe") {
              return true;
            }
          }
        }
      }
      return false;
    },

    _isOwner: function(item) {
      var username = AppContext.appUser.getUsername();
      if (typeof username === "string" && username.length > 0) {
        return (username === item.sys_owner_s);
      }
      return false;
    },

    _mitigateDropdownClip: function(dd,ddul) {
      // Bootstrap dropdown menus clipped by scrollable container
      var self = this;
      var reposition = function() {
        //console.warn($(dd).offset());
        var t = $(dd).offset().top + 15 - $(window).scrollTop();
        var l = $(dd).offset().left;
        $(ddul).css('top',t);
        $(ddul).css('left',l);

        var position = dd.getBoundingClientRect().top;
        var buttonHeight = dd.getBoundingClientRect().height;
        var menuHeight = $(ddul).outerHeight();
        var winHeight = $(window).height();
        if (position > menuHeight && winHeight - position < buttonHeight + menuHeight) {
          //console.warn("dropup","position:",position,"t",t,"buttonHeight",buttonHeight,"menuHeight",menuHeight);
          t = t - menuHeight - buttonHeight - 4;
          $(ddul).css('top',t);
        }
      };
      $(ddul).css("position","fixed");
      $(dd).on('click', function() {reposition();});
      //$(window).scroll(function() {reposition();});
      //$(this.itemsNode).scroll(function() {reposition();});
      //$(window).resize(function() {reposition();});
    },

    _mouseenter: function(e) {
      topic.publish(appTopics.OnMouseEnterResultItem,{item:this.item});
    },

    _mouseleave: function(e) {
      topic.publish(appTopics.OnMouseLeaveResultItem,{item:this.item});
    },

    _renderPreview: function(item, actionsNode, serviceType) {

      // declare preview pane
      var previewPane;

      // create preview area
      var previewArea = domConstruct.create("div");
      var tooltipDialog = new TooltipDialog({
          style: "width: 470px; height: 320px;",
          content: previewArea,

          onBlur: function() {
            // cause to hide dialog whenever user clicks outside the map
            popup.close(tooltipDialog);
          },

          onKeyPress: function(event) {
            // cause to hide dialog whenever ESC key is being pressed
            if (event.keyCode === 27) {
              popup.close(tooltipDialog);
            }
          },

          onShow: function() {
            // focus automatically
            tooltipDialog.focus();

            // create new preview pane
            previewPane = new PreviewPane({serviceType: serviceType}, previewArea);
            previewPane.startup();
          },

          onHide: function() {
            // destroy preview pane
            previewPane.destroy();
            previewPane = null;
          }
      });
      this.own(tooltipDialog);

      // create clickable link to launch preview dialog
      var previewNode = domConstruct.create("a",{
        href: "javascript:void(0)",
        title: string.substitute(i18n.item.actions.titleFormat, {action: i18n.item.actions.preview, title: item.title}),
        "aria-label": string.substitute(i18n.item.actions.titleFormat, {action: i18n.item.actions.preview, title: item.title}),
        innerHTML: i18n.item.actions.preview
      },actionsNode);

      // install 'onclick' event handler to show tooltip dialog
      this.own(on(previewNode, "click", function() {
        popup.open({
          popup: tooltipDialog,
          around: previewNode
        });
      }));
    },

    _renderAddToMap: function(item,links) {
      if (links.length === 0) return;
      var endsWith = function(v,sfx) {return (v.indexOf(sfx,(v.length-sfx.length)) !== -1);};
      var actionsNode = this.actionsNode;
      array.some(links, lang.hitch(this, function(u){
        var serviceType = new ServiceType();
        serviceType.checkUrl(u,item);
        serviceType.title = item.title;
        
        //console.warn("serviceType",serviceType.isSet(),serviceType);
        if (serviceType.isSet()) {
          domConstruct.create("a",{
            href: "javascript:void(0)",
            innerHTML: i18n.item.actions.addToMap,
            title: string.substitute(i18n.item.actions.titleFormat, {action: i18n.item.actions.addToMap, title: item.title}),
            "aria-label": string.substitute(i18n.item.actions.titleFormat, {action: i18n.item.actions.addToMap, title: item.title}),
            onclick: function() {
              topic.publish(appTopics.AddToMapClicked,serviceType);
            }
          },actionsNode);

          // create clickable 'Preview' link if allows
          if (PreviewUtil.canPreview(serviceType)) {
            this._renderPreview(item, actionsNode, serviceType);
          }

          return true;
        }
      }));
    },

    _renderItemLinks: function(itemId,item) {
      if (AppContext.appConfig.searchResults.showLinks) {
        var actionsNode = this.actionsNode;
        var uri = "./rest/metadata/item/"+encodeURIComponent(itemId);
        var htmlNode = domConstruct.create("a",{
          href: uri+"/html",
          target: "_blank",
          title: string.substitute(i18n.item.actions.titleFormat, {action: i18n.item.actions.html, title: item.title}),
          "aria-label": string.substitute(i18n.item.actions.titleFormat, {action: i18n.item.actions.html, title: item.title}),
          innerHTML: i18n.item.actions.html
        },actionsNode);
        var xmlNode = domConstruct.create("a",{
          href: uri+"/xml",
          target: "_blank",
          title: string.substitute(i18n.item.actions.titleFormat, {action: i18n.item.actions.xml, title: item.title}),
          "aria-label": string.substitute(i18n.item.actions.titleFormat, {action: i18n.item.actions.xml, title: item.title}),
          innerHTML: i18n.item.actions.xml
        },actionsNode);
        var jsonNode = domConstruct.create("a",{
          href: uri+"?pretty=true",
          target: "_blank",
          title: string.substitute(i18n.item.actions.titleFormat, {action: i18n.item.actions.json, title: item.title}),
          "aria-label": string.substitute(i18n.item.actions.titleFormat, {action: i18n.item.actions.json, title: item.title}),
          innerHTML: i18n.item.actions.json
        },actionsNode);
       
        if (AppContext.appConfig.system.secureCatalogApp || (AppContext.geoportal.supportsApprovalStatus || 
                AppContext.geoportal.supportsGroupBasedAccess)) {
          var client = new AppClient();
          htmlNode.href = client.appendAccessToken(htmlNode.href);
          xmlNode.href = client.appendAccessToken(xmlNode.href);
          jsonNode.href = client.appendAccessToken(jsonNode.href);
        }
        var v = item.sys_metadatatype_s;
        if (typeof v === "string" && v === "json") {
          htmlNode.style.visibility = "hidden";
          htmlNode.style.display = "none";
          xmlNode.style.visibility = "hidden";
          xmlNode.style.display = "none";
        }
      }
    },
    
    // Returns the smallest longitude arc covering all [west,east] intervals.
    // Intervals with west > east cross the antimeridian; so may the result.
    _mergeLongitudes: function(intervals) {
      var arcs = [];
      for (var i = 0; i < intervals.length; i++) {
        var w = intervals[i][0], e = intervals[i][1];
        var width = (e >= w) ? (e - w) : (e - w + 360);
        if (width >= 360) return [-180, 180];
        arcs.push([w, w + width]);
      }
      arcs.sort(function(a, b) {return a[0] - b[0];});
      var merged = [arcs[0].slice()];
      for (var j = 1; j < arcs.length; j++) {
        var last = merged[merged.length - 1];
        if (arcs[j][0] <= last[1]) last[1] = Math.max(last[1], arcs[j][1]);
        else merged.push(arcs[j].slice());
      }
      // the covering arc is the complement of the largest gap between merged arcs (incl. the wrap-around gap)
      var n = merged.length;
      var gapAfter = n - 1, maxGap = merged[0][0] + 360 - merged[n - 1][1];
      for (var k = 0; k < n - 1; k++) {
        var gap = merged[k + 1][0] - merged[k][1];
        if (gap > maxGap) {maxGap = gap; gapAfter = k;}
      }
      if (maxGap <= 0) return [-180, 180];
      var west = merged[(gapAfter + 1) % n][0];
      var east = merged[gapAfter][1];
      while (east > 180) east -= 360;
      return [west, east];
    },

    _getItemExtent: function(item) {
      var xmin, ymin, xmax, ymax;
      var envs = item && item.envelope_geo;
      if (envs && !lang.isArray(envs)) envs = [envs];
      var lons = [];
      array.forEach(envs || [], function(env) {
        var c = env && env.coordinates;
        if (lang.isArray(c) && c.length >= 2 && lang.isArray(c[0]) && lang.isArray(c[1]) &&
            [c[0][0], c[0][1], c[1][0], c[1][1]].every(function(v) {return typeof v === "number" && isFinite(v);})) {
          // envelope corners are [[west,north],[east,south]]; west > east is kept (antimeridian crossing)
          lons.push([c[0][0], c[1][0]]);
          var s = Math.min(c[0][1], c[1][1]), n = Math.max(c[0][1], c[1][1]);
          ymin = (ymin === undefined) ? s : Math.min(ymin, s);
          ymax = (ymax === undefined) ? n : Math.max(ymax, n);
        }
      });
      if (lons.length > 0) {
        var merged = this._mergeLongitudes(lons);
        xmin = merged[0];
        xmax = merged[1];
      } else if (item && item.shape_geo && lang.isArray(item.shape_geo.coordinates) &&
          lang.isArray(item.shape_geo.coordinates[0])) {
        xmin = 180; xmax = -180; ymin = 90; ymax = -90;
        array.forEach(item.shape_geo.coordinates[0], function(c) {
          if (lang.isArray(c) && c.length >= 2) {
            xmin = Math.min(xmin, c[0]); xmax = Math.max(xmax, c[0]);
            ymin = Math.min(ymin, c[1]); ymax = Math.max(ymax, c[1]);
          }
        });
      }
      var ok = [xmin, ymin, xmax, ymax].every(function(v) {
        return typeof v === "number" && isFinite(v);
      });
      if (!ok || ymin > ymax) return null;
      return {xmin: xmin, ymin: ymin, xmax: xmax, ymax: ymax};
    },

    _renderZoomTo: function(item) {
      if (AppContext.appConfig.searchResults.showZoomTo) {
        // gets the extent of the item and then zooms the search map to that extent.
        var extent = this._getItemExtent(item);
        if (!extent) return;
        var label = string.substitute(i18n.item.actions.titleFormat, {action: i18n.item.actions.zoomTo, title: item.title});
        domConstruct.create("a",{
          href: "javascript:void(0)",
          innerHTML: i18n.item.actions.zoomTo,
          title: label,
          "aria-label": label,
          onclick: function() {
            topic.publish(appTopics.ZoomToItemRequested,{item: item, extent: extent});
          }
        },this.actionsNode);
      }
    },

    _renderDataPopup: function(item) {
      console.log(item);
      var itemData = new ItemData({
        title: this.i18n.item.itemData.title + " - " + item.title,
        item: item,
        style: "width: 80%; max-width: 80%;",
        onHide: function() {
          itemData.destroy();
        }
      });
      itemData.show();
    },
    
    _renderDataHtml: function(item, uri) {
      console.log(item);
      var itemHtml = new ItemHtml({
        title: this._strip(item.title),
        uri: uri,
        style: "width: 80%; max-width: 80%; height: 80%; max-height: 80%;",
        onHide: function() {
          itemHtml.destroy();
        }
      });
      itemHtml.show();
    },
    _renderLinksDropdown: function(item,links) {
    	var dd = domConstruct.create("div",{
          "class": "dropdown"
        },this.actionsNode);
          
    	var ddbtn = domConstruct.create("a",{
            "class": "dropdown-toggle",
            "href": "javascript:void(0)",            
            "id":"dropdownMenuLink",
            "data-bs-toggle": "dropdown",            
            "aria-expanded": false,
            "title": string.substitute(i18n.item.actions.titleFormat, {action: i18n.item.actions.links, title: item.title}),
            "aria-label": string.substitute(i18n.item.actions.titleFormat, {action: i18n.item.actions.links, title: item.title}),
             innerHTML: i18n.item.actions.links
          },dd);

    	domConstruct.create("span",{
            "class": "caret"
          },ddbtn);
          
          var ddul = domConstruct.create("ul",{
            "class": "dropdown-menu",
            "aria-labelledby":"dropdownMenuLink"
          },dd);
          
          array.forEach(links, function(u){
			if(!u)
            {
              return;
            }
            var ddli = domConstruct.create("li",{},ddul);
            domConstruct.create("a",{
              "class": "small",
              href: u,
              target: "_blank",
              title: string.substitute(i18n.item.actions.titleFormat, {action: u, title: item.title}),
              "aria-label": string.substitute(i18n.item.actions.titleFormat, {action: u, title: item.title}),
              innerHTML: u
            },ddli);
          });
         // this._mitigateDropdownClip(dd,ddul);
    },    


    _renderOptionsDropdown: function(itemId,item) {
      var self = this;
      var isOwner = this._isOwner(item);
      var isAdmin = AppContext.appUser.isAdmin();
      var isPublisher = AppContext.appUser.isPublisher();
      var supportsApprovalStatus = AppContext.geoportal.supportsApprovalStatus;
      var supportsGroupBasedAccess = AppContext.geoportal.supportsGroupBasedAccess;
      var supportsCollections = AppContext.geoportal.supportsCollections;
      var links = [];

      if (this._canEditMetadata(item,isOwner,isAdmin,isPublisher)) {
        links.push(domConstruct.create("a",{
          "class": "small",
          href: "javascript:void(0)",
          innerHTML: i18n.item.actions.options.editMetadata,
          onclick: function() {
            var editor = new MetadataEditor({itemId:itemId});
            editor.show();
          }
        }));
      }

      var canManage = ((isOwner && isPublisher) || isAdmin);

      if (canManage) {
        links.push(domConstruct.create("a",{
          "class": "small",
          href: "javascript:void(0)",
          innerHTML: i18n.item.actions.options.uploadMetadata,
          onclick: function() {
            (new UploadMetadata({itemId:itemId})).show();
          }
        }));
		
		// If stac item, add a link to edit the item in the STAC editor
        if (canManage && item.stac_version && item.collection && item.id) {
          links.push(domConstruct.create("a",{
            "class": "small",
            href: "javascript:void(0)",
            innerHTML: i18n.item.actions.options.editStacItem,
            onclick: function() {
              topic.publish(appTopics.EditStacItemRequested,{
                collectionId: item.collection,
                itemId: item.id
              });
            }
          }));
        }
      }

      if (isAdmin) {
        links.push(domConstruct.create("a",{
          "class": "small",
          href: "javascript:void(0)",
          innerHTML: i18n.content.changeOwner.caption,
          onclick: function() {
            var dialog = new ChangeOwner({item:item,itemCard:self});
            dialog.show();
          }
        }));
      }

      if (supportsApprovalStatus && canManage) {
        links.push(domConstruct.create("a",{
          "class": "small",
          href: "javascript:void(0)",
          innerHTML: i18n.content.setApprovalStatus.caption,
          onclick: function() {
            var dialog = new SetApprovalStatus({item:item,itemCard:self});
            dialog.show();
          }
        }));
      }

      if (supportsCollections && canManage) {
        links.push(domConstruct.create("a",{
          "class": "small",
          href: "javascript:void(0)",
          innerHTML: i18n.content.setCollections.caption,
          onclick: function() {
            var dialog = new SetCollections({item:item,itemCard:self});
            dialog.show();
          }
        }));
      }

      if (supportsGroupBasedAccess && canManage) {
        links.push(domConstruct.create("a",{
          "class": "small",
          href: "javascript:void(0)",
          innerHTML: i18n.content.setAccess.caption,
          onclick: function() {
            var dialog = new SetAccess({item:item,itemCard:self});
            dialog.show();
          }
        }));
      }

      if (canManage && AppContext.appConfig.edit && AppContext.appConfig.edit.setField &&
          AppContext.appConfig.edit.setField.allow &&
          (isAdmin || !AppContext.appConfig.edit.setField.adminOnly)) {
        links.push(domConstruct.create("a",{
          "class": "small",
          href: "javascript:void(0)",
          innerHTML: i18n.content.setField.caption,
          onclick: function() {
            var dialog = new SetField({item:item,itemCard:self});
            dialog.show();
          }
        }));
      }

      if (canManage) {
        links.push(domConstruct.create("a",{
          "class": "small",
          href: "javascript:void(0)",
          innerHTML: i18n.content.deleteItems.caption,
          onclick: function() {
            var dialog = new DeleteItems({item:item,itemCard:self});
            dialog.show();
          }
        }));
      }

//      if (canManage) {
//        links.push(domConstruct.create("a",{
//          "class": "small",
//          href: "javascript:void(0)",
//          innerHTML: i18n.item.actions.options.deleteItem,
//          onclick: function() {
//            var dialog = new ConfirmationDialog({
//              title: i18n.item.actions.options.deleteItem,
//              content: item.title,
//              okLabel: i18n.general.del,
//              status: "danger"
//            });
//            dialog.show().then(function(ok){
//              if (ok) {
//                dialog.okCancelBar.showWorking(i18n.general.deleting,false);
//                var client = new AppClient();
//                client.deleteItem(itemId).then(function(response){
//                  topic.publish(appTopics.ItemDeleted,{
//                    itemId: itemId,
//                    searchPane: self.searchPane
//                  });
//                  self.domNode.style.display = "none";
//                  dialog.hide();
//                }).otherwise(function(error){
//                  var msg = i18n.general.error;
//                  console.warn("deleteItem.error",error);
//                  dialog.okCancelBar.showError(msg,false);
//                });
//              }
//            });
//          }
//        }));
//      }

      if (links.length === 0) return;

      var dd = domConstruct.create("div",{
        "class": "dropdown",
        "style": "display:inline-block;"
      },this.actionsNode);
      var ddbtn = domConstruct.create("a",{
        "class": "dropdown-toggle",
        "href": "javascript:void(0)",
        "id":"optionsDropdownMenuLink",
        "data-bs-toggle": "dropdown",        
        "aria-haspopup": true,
        "aria-expanded": false,
        innerHTML: i18n.item.actions.options.caption
      },dd);
      domConstruct.create("span",{
        "class": "caret"
      },ddbtn);
      var ddul = domConstruct.create("ul",{
        "class": "dropdown-menu",
        "aria-labelledby":"optionsDropdownMenuLink"
      },dd);
      array.forEach(links,function(link){
        var ddli = domConstruct.create("li",{},ddul);
        ddli.appendChild(link);
      });
     // this._mitigateDropdownClip(dd,ddul);
    },

    _renderOwnerAndDate: function(item) {
      var owner = item.sys_owner_s;
      var date = item.sys_modified_dt;
      var permissions = ""
      var keywordsArray = item.keywords_s;
      var keywords = null;
      
      var MAX_KEYWORDS_LENGTH = 50;
      if (keywordsArray && Array.isArray(keywordsArray)) {
        for (var i=0; i<keywordsArray.length; i++) {
          var currKeyword = keywordsArray[i];
          if ( (keywords? keywords.length + ", ".length: 0) + currKeyword.length < MAX_KEYWORDS_LENGTH) {
            if (keywords) {
              keywords += ", ";
            } else {
              keywords = "";
            }
            keywords += currKeyword;
          }
        }
      }
      
      if (typeof date === "string" && date.length > 0) {
        var idx = date.indexOf("T");
        if (idx > 0) date =date.substring(0,idx);
      }
      
      if (AppContext.appUser.isAdmin() || this._isOwner(item)) {
        if (AppContext.geoportal.supportsGroupBasedAccess) {
          v = item.sys_access_s;
          if (v === "private") {
            permissions = i18n.content.setAccess._private;
          } else {
            permissions = i18n.content.setAccess._public;
          }
        }
      }

      // set individual fields
      if (AppContext.appConfig.searchResults.showOwner) {
        if (owner && owner.length > 0) {
          util.setNodeText(this.ownerNode, owner);
        } else {
          util.setNodeText(this.ownerNode, i18n.item.notAvailable);
        }
      } else {
        domStyle.set(this.ownerSection, "display", "none")
      }

      if (AppContext.appConfig.searchResults.showDate) {
        if (date && date.length > 0) {
          util.setNodeText(this.dateNode, date);
        } else {
          util.setNodeText(this.dateNode, i18n.item.notAvailable);
        }
      } else {
        domStyle.set(this.dateSection, "display", "none")
      }

      if (AppContext.appConfig.searchResults.showAccess) {
        if (permissions && permissions.length > 0) {
          util.setNodeText(this.permissionsNode, permissions);
        } else {
          util.setNodeText(this.permissionsNode, i18n.item.notAvailable);
        }
      } else {
        domStyle.set(this.permissionSection, "display", "none")
      }
      
      if (keywords && keywords.length > 0) {
        util.setNodeText(this.keywordsNode, keywords);
      } else {
        util.setNodeText(this.keywordsNode, i18n.item.notAvailable);
      }
    },

    _renderThumbnail: function(item) {
      var show = AppContext.appConfig.searchResults.showThumbnails;
      var thumbnailNode = this.thumbnailNode;
      if (show && typeof item.thumbnail_s === "string" && item.thumbnail_s.indexOf("http") === 0) {
        setTimeout(function(){
          thumbnailNode.src = util.checkMixedContent(item.thumbnail_s);
        },1);
      } else {
        thumbnailNode.style.display = "none";
      }
      //thumbnailNode.src = "http://placehold.it/80x60";
    },

    _renderFootprint: function(item) {
      var show = AppContext.appConfig.searchResults.showFootprint;
      var footprintNode = this.footprintNode;

      if (!show || !footprintNode) {
        if (footprintNode) footprintNode.style.display = "none";
        return;
      }

      var west = 180;
      var east = -180;
      var south = 90;
      var north = -90;
      var hasBounds = false;

      // Prefer envelope when available.
      if (item.envelope_geo && Array.isArray(item.envelope_geo) && item.envelope_geo[0] && item.envelope_geo[0].coordinates) {
        west = item.envelope_geo[0].coordinates[0][0];
        south = item.envelope_geo[0].coordinates[0][1];
        east = item.envelope_geo[0].coordinates[1][0];
        north = item.envelope_geo[0].coordinates[1][1];
        hasBounds = true;
      }

      // Fall back to bounds from shape coordinates.
      if (!hasBounds && item.shape_geo && Array.isArray(item.shape_geo.coordinates) && Array.isArray(item.shape_geo.coordinates[0])) {
        for (var i = 0; i < item.shape_geo.coordinates[0].length; i++) {
          var coordinate = item.shape_geo.coordinates[0][i];
          west = Math.min(west, coordinate[0]);
          east = Math.max(east, coordinate[0]);
          south = Math.min(south, coordinate[1]);
          north = Math.max(north, coordinate[1]);
        }
        hasBounds = (west <= east && south <= north);
      }

      if (!hasBounds) {
        footprintNode.style.display = "none";
        return;
      }

      // Add a small buffer so the footprint area is not tightly clipped.
      var paddedWest = west - 0.25;
      var paddedSouth = south - 0.25;
      var paddedEast = east + 0.25;
      var paddedNorth = north + 0.25;
	  var mapRequest = AppContext.appConfig.search.footPrintServiceUrl;
	  if(!mapRequest||mapRequest.length===0) {
      	var mapRequest = "https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/export";
	}
      mapRequest += "?bbox=" + paddedWest + "," + paddedSouth + "," + paddedEast + "," + paddedNorth;
      mapRequest += "&bboxSR=4326";
      mapRequest += "&size=300,200";
      mapRequest += "&format=png";
      mapRequest += "&transparent=true";
      mapRequest += "&f=image";

      footprintNode.style.display = "";
      footprintNode.innerHTML = "";
      domConstruct.create("img", {
        src: mapRequest,
        alt: string.substitute(i18n.item.actions.titleFormat, {action: "Footprint", title: item.title})
      }, footprintNode);
    },
	
    _uniqueLinks: function(item) {
      var links = [];
      if (typeof item.links_s === "string") {
        links = [item.links_s];
      } else if (lang.isArray(item.links_s)) {
        array.forEach(item.links_s, function(u){
          if (links.indexOf(u) === -1) links.push(u);
        });
      }
      return links;
    },

    _renderServiceStatus: function(item) {
      var type;
      var authKey = AppContext.appConfig.statusChecker.authKey;
      if (authKey && string.trim(authKey).length>0) {
        if (item && item.resources_nst) {
          if (item.resources_nst.length) {
            for (var i=0; i<item.resources_nst.length; i++) {
              type = this._translateService(item.resources_nst[i].url_type_s);
              if (type) {
                this._checkService(item._id,type);
                break;
              }
            }
          } else {
            type = this._translateService(item.resources_nst.url_type_s);
            if (type) {
              this._checkService(item._id,type);
            }
          }
        }
      }
    },

    _checkService: function(id,type) {
      console.log("Service check for: ", id, type);
      xhr.get("viewer/proxy.jsp?"+AppContext.appConfig.statusChecker.apiUrl,{
        query: {
          auth: AppContext.appConfig.statusChecker.authKey,
          type: type,
          id: id
        },
        handleAs: "json"
      }).then(lang.hitch({self: this, id: id, type: type},this._drawStatusIcon));
    },

    _drawStatusIcon: function(response) {
      if (response.error) {
        console.error(response.error);
      } else if (response.data!=null && response.data.constructor==Array && response.data.length>0) {
        var score = response.data[0].summary.scoredTest.currentScore;
        this.self._setServiceCheckerIcon(score,this.id,this.type);
      }
    },

    _setServiceCheckerIcon: function(score,id,type) {
      console.log("SCORE", score);
      var imgSrc;
      var info;
      if(!score || score < 0) {
        imgSrc = "Unknown16.png";
        info = i18n.item.statusChecker.unknown;
      } else if(score <= 25) {
        imgSrc = "VeryBad16.png";
      } else if(score <= 50 ) {
        imgSrc = "Bad16.png";
      } else if(score <= 75 ) {
        imgSrc = "Good16.png";
      } else if(score > 75 && score <= 100) {
        imgSrc = "Excellent16.png";
      } else {
        imgSrc = "Unknown16.png";
        info = i18n.item.statusChecker.unknown;
      }
      if (!info) {
        info = string.substitute(i18n.item.statusChecker.status,{score: score});
      }

      var link = domConstruct.create("a",{
        href: AppContext.appConfig.statusChecker.infoUrl+"?auth="+AppContext.appConfig.statusChecker.authKey+"&uId="+id+"&serviceType="+type,
        target: "_blank",
        alt: info,
        "class": "g-item-status"
      });
      domConstruct.place(link,this.titleNode,"first");

      var iconPlace = domConstruct.create("img",{
        src: "images/serviceChecker"+imgSrc,
        alt: info,
        height: 16,
        width: 16
      });
      domConstruct.place(iconPlace,link);

      var tooltip = new Tooltip({
        connectId: link,
        label: info,
        position: ['below']
      });
      tooltip.startup();
    },

    _translateService: function(service) {
      if (service) {
        service = service.toLowerCase();
        if (this.allowedServices[service]) {
          return this.allowedServices[service];
        }
      }
      return null;
    },

    _renderUrlLinks: function(item) {
      if (AppContext.appConfig.searchResults.showCustomLinks) {
        this._renderUrlLink(item.url_thumbnail_s, i18n.item.actions.urlLinks.thumbnail, item.title);
        this._renderUrlLink(item.url_website_s, i18n.item.actions.urlLinks.website, item.title);
        this._renderUrlLink(item.url_project_metadata_s, i18n.item.actions.urlLinks.projectMetadata, item.title);
		if (item.stac_version) {
			var stacItemUrl = new URL("stac/collections/" + encodeURIComponent(item.collection) + "/items/" + encodeURIComponent(item.id), window.location.href).href;
			this._renderUrlLink(stacItemUrl, i18n.item.actions.urlLinks.granule, item.title);
		} else { 
			this._renderUrlLink(item.url_granule_s, i18n.item.actions.urlLinks.granule, item.title);
		}
        this._renderUrlLink(item.url_http_download_s, i18n.item.actions.urlLinks.downloadHTTP, item.title);
        this._renderUrlLink(item.url_ftp_download_s, i18n.item.actions.urlLinks.downloadFTP, item.title);
      }
    },

    _renderUrlLink: function(href, caption, itemTitle) {
      var actionsNode = this.actionsNode;

      if (href && href.length > 0) {
        var linkProps = {
          href: href,
          target: "_blank",
          "class": "g-item-status",
          innerHTML:this._strip(caption)
        };
        // unique accessible name: "<caption> - <item title>" (starts with visible text)
        if (itemTitle) {
          linkProps["aria-label"] = string.substitute(i18n.item.actions.titleFormat,
            {action: this._strip(caption), title: itemTitle});
        }
        var link = domConstruct.create("a",linkProps, actionsNode);
      }
    },

    _renderId: function (item) {
    /* This node will allow jquery to
    grab identifiers, without having to resort to parsing URLS
     */
        var idNode = this.idNode;
        var esId = item._id;
        var fid = item.fileid;

        domAttr.set(idNode,{ 'esId': esId } );

        if (fid) {
        	domAttr.set(idNode,{ 'fileid': fid } );
        }

    },

    _renderTitleLink: function(itemId,item) {
      var v = item.sys_metadatatype_s;
      var recordType = item.type ? item.type : "XML metadata";
      var titleNode = this.titleNode;

      if ((recordType && recordType === "Feature") || (typeof v === "string" && v === "json")) {
        //util.setNodeText(this.titleNode,item.title);

        var htmlNode = domConstruct.create("a",{
          href: "#",
          innerHTML: item.title
        },titleNode);
        //htmlNode.appendChild(document.createTextNode(item.title));
        this.own(on(htmlNode, "click", lang.hitch({self: this, item: item}, function(evt){
          this.self._renderDataPopup(item);
        })));

      } else {
        var titleNode = this.titleNode;
        
        // generate link for the title:
        // 1 - if the item includes a links array then look for a link with rel=self
        var theLink = "";
        var theTarget = "_blank";
        if ((item.links) && (item.links[0])) {
          for (i=0; i<item.links.length; i++) {
            if (item.links[i].rel === 'self') {
              theLink = item.links[i].href;
              break;
            }
          }
        }
        // 2 - if not found, look for and take the first link in url_granule_s array
        if (theLink.length < 1) {
          if (item.url_granule_s) {
            if (item.url_granule_s[0]) {
              theLink = item.url_granule_s[0];
            }
          }
        }
        // 3 - if still not found, use this
        if (theLink.length < 1) {
          theLink = "javascript:void(0)";
          theTarget = "";
        }
        
        var htmlNode = domConstruct.create("a",{
          href: theLink,
          title: item.title,
          "aria-label": item.title,
          "target": theTarget,
          //innerHTML: item.title, 
        },titleNode);
        htmlNode.appendChild(document.createTextNode(item.title));
        
        this.own(on(htmlNode, "click", lang.hitch({self: this, item: item}, function(evt){
          // if target = _blank, it means this is a STAC configuration and 
          // the title links to a separate API call. Otherwise try to render 
          // the HTML view of the metadata
          if (evt.srcElement.target != "_blank") {
            var uri = "./rest/metadata/item/"+encodeURIComponent(itemId) + "/html";
            
            if (AppContext.appConfig.system.secureCatalogApp || (AppContext.geoportal.supportsApprovalStatus || 
                    AppContext.geoportal.supportsGroupBasedAccess)) {
            	  var client = new AppClient();    
                  url = client.appendAccessToken(url); 
             }
            this.self._renderDataHtml(item, uri);
          } 
        })));
      }
    },
	  
    _strip: function(html) {
      let doc = new DOMParser().parseFromString(html, 'text/html');
      return doc.body.textContent || "Metadata Information";
    }
  });

  return oThisClass;
});
