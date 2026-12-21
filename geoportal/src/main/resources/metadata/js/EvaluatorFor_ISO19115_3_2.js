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

G.evaluators.iso19115_3_2 = {

  version: "iso19115_3.v2",

  evaluate: function(task) {
    this.evalBase(task);
    this.evalService(task);
    this.evalSpatial(task);
    this.evalTemporal(task);
    this.evalLinks(task);
    this.evalTheme(task);
  },

  evalBase: function(task) {
    var item = task.item, root = task.root;
    var iden = G.getNode(task,root,"//mdb2:identificationInfo/mri2:MD_DataIdentification");

    /* general */
    G.evalProp(task,item,root,"fileid","/mdb2:MD_Metadata/mdb2:metadataIdentifier/mcc2:MD_Identifier/mcc2:code/gco2:CharacterString");
    G.evalProp(task,item,root,"title","/mdb2:MD_Metadata/mdb2:identificationInfo/mri2:MD_DataIdentification/mri2:citation/cit2:CI_Citation/cit2:title/*/text()");
    G.evalProp(task,item,root,"description","/mdb2:MD_Metadata/mdb2:identificationInfo/mri2:MD_DataIdentification/mri2:abstract/gco2:CharacterString");
    G.evalProps(task,item,root,"keywords_s","//mri2:MD_TopicCategoryCode | //mri2:descriptiveKeywords/mri2:MD_Keywords/mri2:keyword/gco2:CharacterString");
    G.evalProp(task,item,root,"thumbnail_s","//mcc2:MD_BrowseGraphic/mcc2:fileName/gco2:CharacterString");
    G.evalProps(task,item,root,"contact_organizations_s","//cit2:CI_Responsibility/cit2:party/cit2:name/*/text()");
    G.evalProps(task,item,root,"contact_people_s","//cit2:CI_Responsibility/cit2:party/cit2:name/*/text()");
    G.evalProps(task,item,root,"metadata_language_s","/mdb2:MD_Metadata/mdb2:defaultLocale/lan2:PT_Locale/lan2:language/lan2:LanguageCode/@codeListValue");
    
    
    /* links */
    G.evalProps(task,item,root,"links_s","//mrd2:MD_DigitalTransferOptions/mrd2:onLine/cit2:CI_OnlineResource/cit2:linkage/gco2:CharacterString");    

    /* identification */
    G.evalProp(task,item,root,"apiso_Identifier_s","/mdb2:MD_Metadata/mdb2:metadataIdentifier/mcc2:MD_Identifier/mcc2:code/gco2:CharacterString");
    G.evalProp(task,item,root,"apiso_Title_txt","/mdb2:MD_Metadata/mdb2:identificationInfo/mri2:MD_DataIdentification/mri2:citation/cit2:CI_Citation/cit2:title/gco2:CharacterString");
    G.evalProp(task,item,root,"apiso_Abstract_txt","/mdb2:MD_Metadata/mdb2:identificationInfo/mri2:MD_DataIdentification/mri2:abstract/gco2:CharacterString");
    G.evalProp(task,item,root,"apiso_BrowseGraphic_s","//mcc2:MD_BrowseGraphic/mcc2:fileName/gco2:CharacterString");
    G.evalProp(task,item,root,"apiso_OrganizationName_txt","//cit2:CI_Responsibility/cit2:party/cit2:name/*/text()");

    /* subject */
    G.evalProps(task,item,root,"apiso_Subject_txt","//mri2:MD_TopicCategoryCode | //mri2:descriptiveKeywords/mri2:MD_Keywords/mri2:keyword/gco2:CharacterString");
    G.evalProps(task,item,root,"apiso_Format_s","/mdb2:MD_Metadata/mdb2:distributionInfo/mrd2:MD_Distribution/mrd2:distributionFormat/mrd2:MD_Format/mrd2:formatSpecificationCitation/cit2:CI_Citation/cit2:title/gco2:CharacterString");
    G.evalProps(task,item,root,"apiso_TopicCategory_s","//mri2:MD_TopicCategoryCode");
    G.evalProps(task,item,root,"apiso_KeywordType_s","/mdb2:MD_Metadata/mdb2:identificationInfo/mri2:MD_DataIdentification/mri2:descriptiveKeywords/mri2:MD_Keywords/mri2:type/mri2:MD_KeywordTypeCode");
    G.evalCode(task,item,root,"apiso_Type_s","/mdb2:MD_Metadata/mdb2:metadataScope/mdb2:MD_MetadataScope/mdb2:resourceScope/mcc2:MD_ScopeCode/@codeListValue");

    /* dates */
    G.evalDate(task, item, iden, "apiso_CreationDate_dt", "/mdb2:MD_Metadata/mdb2:dateInfo/cit2:CI_Date/cit2:date/gco2:DateTime[../../cit2:dateType/cit2:CI_DateTypeCode/@codeListValue='creation']");
    G.evalDate(task, item, iden, "apiso_RevisionDate_dt", "/mdb2:MD_Metadata/mdb2:dateInfo/cit2:CI_Date/cit2:date/gco2:DateTime[../../cit2:dateType/cit2:CI_DateTypeCode/@codeListValue='revision']");
    G.evalDate(task, item, iden, "apiso_PublicationDate_dt", "/mdb2:MD_Metadata/mdb2:dateInfo/cit2:CI_Date/cit2:date/gco2:DateTime[../../cit2:dateType/cit2:CI_DateTypeCode/@codeListValue='publication']");

    /* language */
    G.evalCode(task,item,root,"apiso_Language_s","/mdb2:MD_Metadata/mdb2:defaultLocale/lan2:PT_Locale/lan2:language/lan2:LanguageCode/@codeListValue");
    G.evalCode(task,item,iden,"apiso_ResourceLanguage_s","/mdb2:MD_Metadata/mdb2:defaultLocale/lan2:PT_Locale/lan2:language/lan2:LanguageCode/@codeListValue");

    /* constraints */
    G.evalProps(task,item,root,"apiso_AccessConstraints_s","/mdb2:MD_Metadata/mdb2:identificationInfo/mri2:MD_DataIdentification/mri2:resourceConstraints/mco2:MD_Constraints/mco2:useLimitation/gco2:CharacterString");
    G.evalProps(task,item,root,"apiso_OtherConstraints_s","/mdb2:MD_Metadata/mdb2:identificationInfo/mri2:MD_DataIdentification/mdb2:resourceConstraints/mco2:MD_LegalConstraints/mco2:otherConstraints/gco2:CharacterString");
    G.evalProps(task,item,root,"apiso_Classification_s","/mdb2:MD_Metadata/mdb2:identificationInfo/mri2:MD_DataIdentification/mdb2:resourceConstraints/mco2:MD_SecurityConstraints/mco2:classification/mco2:MD_ClassificationCode/@codeListValue");
    G.writeProp(item,"apiso_HasSecurityConstraints_b",G.hasNode(task,root,"//mco2:MD_SecurityConstraints"));
    
    /* hierarchical category */
    
    /*
     * There are two distinct cases of the source of the hierarchical category 
     * information: metadata or a legacy system (service). Hierarchical category
     * is always a string with pipe (|) separated category names like: 
     * "Category|Oceanic|Temperature". If other separator is desired, update
     * replace delimiter declaration in hierarchy_tokenizer and 
     * reverse_hierarchy_tokenizer within elastic-mappings.json and
     * elastic-mappings-7.json, then recreate Elastic Search index.
     * 
     * If the source is metadata or, more accurately: a field from within metadata
     * use G.evalProps to read that information and put into 'src_category_cat
     * property (Example 1)
     * 
     * If the source of the metadata is an UNC folder or WAF folder, it is possible
     * to use folder structure as category (Example 2)
     * 
     * If the source is a legacy system, you may consider making an AJAX call to
     * this system and receive mapping information then use it to update
     * 'user_category_cat' property (Example 3). In this example a simple service 
     * is listening on port 3000 and is awaiting for the HTTP GET request in the 
     * form of the following pattern: http://localhost:3000/<fileId> where file 
     * id is information extracted from the metadata itself. External service is 
     * able to map file it into category and provide a JSON response as below:
     * {
     *  "category": <category>
     * }
     * 
     * NOTE! While first example uses 'src_category_cat' the second one uses 
     * 'user_category_cat'. This is not a mistake; prefixes like 'src_' and 
     * 'user_' denotes if particular property should be replaced or preserved
     * during record update (harvesting).
     * 
     * In order to 'user_category_cat' be used instead of 'src_category_cat'
     * update code of the Hierachical Category facet in SearchPanel.html
     */
   
// //Example 1
//    G.evalProps(task,item,root,"src_category_cat","//gmd:MD_TopicCategoryCode");

// //Example 2
//    var json = task.suppliedJson;
//    if (json && (json.src_source_type_s === "UNC" || json.src_source_type_s === "WAF") 
//             && json.src_uri_s && json.src_source_uri_s && json.src_source_uri_s.startsWith(json.src_source_type_s)) {
//      var src_root = json.src_source_uri_s.substr(json.src_source_type_s.length+1);
//      var src_root_index = json.src_uri_s.indexOf(src_root);
//      if (src_root_index >= 0) {
//        var src_base = json.src_uri_s.substr(src_root_index + src_root.length);
//        src_base = src_base.split("/").filter(function(p) { return p.length > 0; }).slice(0, -1);
//        src_base.unshift(src_root);
//        var category = src_base.join("|");
//        item["src_category_cat"] = [ category ];
//      }
//    }

// //Example 3
//    try {
//      var response = JSON.parse(G.httpGet("http://localhost:3000/"+item.fileid));
//      if (response && response.category && response.category.length > 0) {
//        item["user_category_cat"] = [ response.category ];
//      }
//    } catch(exception) {
//      print(exception);
//    }
    
  },
  
  evalTheme: function(task) {	
    var item = task.item, root = task.root;    
    G.evalProps(task,item,root,"src_category_cat","/mdb2:MD_Metadata/mdb2:identificationInfo/mri2:MD_DataIdentification/mri2:descriptiveKeywords/mri2:MD_Keywords[./mri2:thesaurusName/cit2:CI_Citation/cit2:title/gco2:CharacterString='UN GGIM']/mri2:keyword/gco2:CharacterString");
  },

  evalService: function(task) {
    var item = task.item, root = task.root;

    G.evalResourceLinks(task,item,root,"//mrd2:MD_DigitalTransferOptions/mrd2:onLine/cit2:CI_OnlineResource/cit2:linkage/gco2:CharacterString");
  },

  evalSpatial: function(task) {
    var item = task.item, root = task.root;
    var hasEnvelope = false;
    G.forEachNode(task,root,"/mdb2:MD_Metadata/mdb2:identificationInfo/mri2:MD_DataIdentification/mri2:extent/gex2:EX_Extent/gex2:geographicElement/gex2:EX_GeographicBoundingBox",function(node){
      var xmin = G.Val.chkDbl(G.getString(task,node,"gex2:westBoundLongitude/gco2:Decimal"),null);
      var ymin = G.Val.chkDbl(G.getString(task,node,"gex2:southBoundLatitude/gco2:Decimal"),null);
      var xmax = G.Val.chkDbl(G.getString(task,node,"gex2:eastBoundLongitude/gco2:Decimal"),null);
      var ymax = G.Val.chkDbl(G.getString(task,node,"gex2:northBoundLatitude/gco2:Decimal"),null);
      //print("xmin="+xmin+ "ymin="+ymin+ "xmax="+xmax+ "ymax="+ymax);
      var result = G.makeEnvelope(xmin,ymin,xmax,ymax);
      if (result && result.envelope) {
        G.writeMultiProp(task.item,"envelope_geo",result.envelope);
        if (result.center) {
          G.writeMultiProp(task.item,"envelope_cen_pt",result.center);
        }
        hasEnvelope = true;
      }
    });
    G.forEachNode(task,root,"/mdb2:MD_Metadata/mdb2:referenceSystemInfo/mrs2:MD_ReferenceSystem/mrs2:referenceSystemIdentifier/mcc2:MD_Identifier",function(node){
      var crsId = G.getString(task,node,"mcc2:code/*/text()");
      var crsAuth = G.getString(task,node,"mcc2:codeSpace/*/text()");
      var crsVer = G.getString(task,node,"mcc2:version/*/text()");
      if (crsId !== null && crsId.length > 0) {
        var crs = {"id_s": crsId};
        if (crsAuth !== null && crsAuth.length > 0) crs["authority_s"] = crsAuth;
        if (crsVer !== null && crsVer.length > 0) crs["version_s"] = crsVer;
        item["apiso_CRS"] = crs;
      }
    });
    G.evalProps(task,item,root,"apiso_GeographicDescriptionCode_s","/mdb2:MD_Metadata/mdb2:identificationInfo/mri2:MD_DataIdentification/mri2:extent/gex2:EX_Extent/gex2:geographicElement/gex2:EX_GeographicBoundingBox/gex2:extentTypeCode/gco2:Boolean");
    G.evalProp(task,item,root,"apiso_Denominator_i","/mdb2:MD_Metadata/mdb2:identificationInfo/mri2:MD_DataIdentification/mri2:spatialResolution/mri2:MD_Resolution/mri2:equivalentScale/mri2:MD_RepresentativeFraction/mri2:denominator/gco2:Integer");
    G.evalProp(task,item,root,"apiso_DistanceValue_d","/mdb2:MD_Metadata/mdb2:identificationInfo/mri2:MD_DataIdentification/mri2:spatialResolution/mri2:MD_Resolution/mri2:distance/gco2:Distance");
    G.evalProp(task,item,root,"apiso_DistanceUOM_s","/mdb2:MD_Metadata/mdb2:identificationInfo/mri2:MD_DataIdentification/mri2:spatialResolution/mri2:MD_Resolution/mri2:distance/gco2:Distance/@uom");
    
    if (task.parseGml) {
      var geojsons = {};
      G.forEachNode(task,root,"/mdb2:MD_Metadata/mdb2:identificationInfo/mri2:MD_DataIdentification/mri2:extent/gex2:EX_Extent/gex2:geographicElement/gex2:EX_BoundingPolygon",function(gmdPolygonNode) {
        var geojson = GML.toGeoJson(task, gmdPolygonNode);
        if (geojson) {
          if (!geojsons[geojson.type]) {
            geojsons[geojson.type] = [];
          }
          geojsons[geojson.type].push(geojson);
        }
      });
      
      Object.keys(geojsons).forEach(function(key, kidx){
        if (kidx==0) {
          geojsons[key].forEach(function(g, idx) {
            if (idx==0) {
              G.writeProp(task.item, "shape_geo", g );
            }
          });
        }
      });
      
      if (!hasEnvelope && task.bbox) {
        var result = G.makeEnvelope(task.bbox[0][0],task.bbox[0][1],task.bbox[1][0],task.bbox[1][1]);
        java.lang.System.out.println(JSON.stringify(result));
        if (result && result.envelope) {
          G.writeMultiProp(task.item,"envelope_geo",result.envelope);
          if (result.center) {
            G.writeMultiProp(task.item,"envelope_cen_pt",result.center);
          }
          hasEnvelope = true;
        }
      }
    }
  },

  evalTemporal: function(task) {
    var item = task.item, root = task.root;
    G.forEachNode(task,root,"//gex2:EX_Extent/gex2:temporalElement/gex2:EX_TemporalExtent/gex2:extent",function(node){
      var params = null;
      if (G.hasNode(task,node,"gml2:TimeInstant/gml2:timePosition")) {
        params = {
          instant: {
            date: G.getString(task,node,"gml2:TimeInstant/gml2:timePosition"),
            indeterminate: G.getString(task,node,"gml2:TimeInstant/gml2:timePosition/@indeterminatePosition")
          }
        };       
      } else if (G.hasNode(task,node,"gml2:TimePeriod/gml2:beginPosition")) {
        params = {
          begin: {
            date: G.getString(task,node,"gml2:TimePeriod/gml2:beginPosition"),
            indeterminate: G.getString(task,node,"gml2:TimePeriod/gml2:beginPosition/@indeterminatePosition")
          },
          end: {
            date: G.getString(task,node,"gml2:TimePeriod/gml2:endPosition"),
            indeterminate: G.getString(task,node,"gml2:TimePeriod/gml2:endPosition/@indeterminatePosition")
          } 
        };       
      } else if (G.hasNode(task,node,"gml2:TimePeriod/gml2:begin")) {
        params = {
          begin: {
            date: G.getString(task,node,"gml2:TimePeriod/gml2:begin/gml2:TimeInstant/gml2:timePosition"),
            indeterminate: G.getString(task,node,"gml2:TimePeriod/gml2:begin/gml2:TimeInstant/gml2:timePosition/@indeterminatePosition")
          },
          end: {
            date: G.getString(task,node,"gml2:TimePeriod/gml2:end/gml2:TimeInstant/gml2:timePosition"),
            indeterminate: G.getString(task,node,"gml2:TimePeriod/gml2:end/gml2:TimeInstant/gml2:timePosition/@indeterminatePosition")
          } 
        };

      } else if (G.hasNode(task,node,"gml32:TimeInstant/gml32:timePosition")) {  
        params = {
          instant: {
            date: G.getString(task,node,"gml32:TimeInstant/gml32:timePosition"),
            indeterminate: G.getString(task,node,"gml32:TimeInstant/gml32:timePosition/@indeterminatePosition")
          }
        };       
      } else if (G.hasNode(task,node,"gml32:TimePeriod/gml32:beginPosition")) {
        params = {
          begin: {
            date: G.getString(task,node,"gml32:TimePeriod/gml32:beginPosition"),
            indeterminate: G.getString(task,node,"gml32:TimePeriod/gml32:beginPosition/@indeterminatePosition")
          },
          end: {
            date: G.getString(task,node,"gml32:TimePeriod/gml32:endPosition"),
            indeterminate: G.getString(task,node,"gml32:TimePeriod/gml32:endPosition/@indeterminatePosition")
          } 
        };      
      } else if (G.hasNode(task,node,"gml32:TimePeriod/gml32:begin")) {
        params = {
          begin: {
            date: G.getString(task,node,"gml32:TimePeriod/gml32:begin/gml32:TimeInstant/gml32:timePosition"),
            indeterminate: G.getString(task,node,"gml32:TimePeriod/gml32:begin/gml32:TimeInstant/gml32:timePosition/@indeterminatePosition")
          },
          end: {
            date: G.getString(task,node,"gml32:TimePeriod/gml32:end/gml32:TimeInstant/gml32:timePosition"),
            indeterminate: G.getString(task,node,"gml32:TimePeriod/gml32:end/gml32:TimeInstant/gml32:timePosition/@indeterminatePosition")
          } 
        };
      }

      if (params) G.analyzeTimePeriod(task,params);
    }); 
  },
  
  evalLinks: function(task) {
    var item = task.item, root = task.root;
    G.evalProp(task,item,root,"url_thumbnail_s","//mcc2:MD_BrowseGraphic/mcc2:fileName/gco2:CharacterString");
    G.evalProp(task,item,root,"url_website_s","/mdb2:MD_Metadata/mdb2:identificationInfo/mri2:MD_DataIdentification/mri2:citation/cit2:CI_Citation/cit2:CI_OnlineResource/cit2:linkage/gco2:CharacterString");
  }

};
