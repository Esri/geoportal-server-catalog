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

(function(){

  gs.provider.csw.GetRecordsParser = gs.Object.create(gs.Proto,{

    cswProvider: {writable: true, value: null},
    ids: {writable: true, value: null},
    modifiedFrom: {writable: true, value: null},
    modifiedTo: {writable: true, value: null},
    q: {writable: true, value: null},
    task: {writable: true, value: null},
    xmlInfo: {writable: true, value: null},

    parseBody: {writable:true,value:function(cswProvider,task) {	
      this.ids = [];
      this.cswProvider = cswProvider;
      this.task = task;
      this.xmlInfo = null;
      var body = null, xmlInfo = null, ows, msg;
      var filterNode, sortByNode, hasBody = false;

      if (task.request && task.request.body && typeof task.request.body === "string") {
        body = task.request.body.trim();
        if (body.length > 0) {
          hasBody = true;
          try {
            xmlInfo = this.xmlInfo = task.context.newXmlInfo(task,body);
          } catch(ex) {
            msg = "Error parsing GetRecords xml:";
            if (ex && ex.message) msg += ex.message;
            ows = gs.Object.create(gs.provider.csw.OwsException);
            ows.put(task,ows.OWSCODE_NoApplicableCode,"",msg);
            //console.log("Error parsing GetRecords xml.");
            //console.error(ex);
          }
        }
      }
      if (!hasBody) {
        this._parseKvpConstraint(task);
        return;
      }
      if (!xmlInfo || !xmlInfo.root) return;

      var rootInfo = xmlInfo.getNodeInfo(xmlInfo.root);
      if (rootInfo.localName === "GetRecords") {
        if (rootInfo.namespaceURI === task.uris.URI_CSW2) {
          task.isCsw2 = true;
        }
      } else {
        return; // TODO throw an error?
      }

      xmlInfo.forEachAttribute(xmlInfo.root,function(attr){
        if (attr.localName === "startPosition") {
          var start = task.val.strToInt(attr.nodeText,-1);
          // TODO should this be >= 1
          if (start >= 1) {
            // TODO start = start - 1; is this correct indexOffset??
            cswProvider.addOverrideParameter(task,"start",""+start);
          }
        } else if (attr.localName === "maxRecords") {
          var maxRecords = attr.nodeText;
          if (maxRecords.toLowerCase !== "unlimited") {
            var num = task.val.strToInt(maxRecords,-1);
            if (num >= 0) {
              cswProvider.addOverrideParameter(task,"num",""+num);
            }
          }
        } else if (attr.localName === "outputSchema") {
          cswProvider.addOverrideParameter(task,"outputSchema",attr.nodeText);
        }
      });

      xmlInfo.forEachChild(xmlInfo.root,function(level2){
        if (level2.localName === "Query") {
          xmlInfo.forEachChild(level2.node,function(level3){
            if (level3.localName === "ElementSetName") {
              var elementSet = level3.nodeText;
              if (typeof elementSet === "string" && elementSet.trim().length > 0) {
                cswProvider.addOverrideParameter(task,"ElementSetName",elementSet.trim());
              }
            } else if (level3.localName === "Constraint") {
              xmlInfo.forEachChild(level3.node,function(level4){
                if (level4.localName === "Filter") {
                  filterNode = level4.node;
                }
              });
            } else if (level3.localName === "SortBy") {
              sortByNode = level3.node;
            }
          });
        }
      });

      this._evaluate(filterNode,sortByNode);
    }},

    _evaluate: {writable:true,value:function(filterNode,sortByNode) {
      var task = this.task, msg, ows;
      try{
        if (filterNode) this._parseFilter(filterNode);
        if (sortByNode) this._parseSortBy(sortByNode);
      } catch(ex) {
        if (ex && ex.message && ex.message === "OWSException") {
          // ignore this, the exception has already been set
        } else {
          msg = "Error evaluating GetRecords request:";
          if (ex && ex.message) msg += ex.message;
          ows = gs.Object.create(gs.provider.csw.OwsException);
          ows.put(task,ows.OWSCODE_NoApplicableCode,"",msg);
        }
      }
    }},

    /* KVP: constraint + constraintLanguage (GET requests, no POST body) */
    _parseKvpConstraint: {writable:true,value:function(task) {
      var cswProvider = this.cswProvider, xmlInfo = null, rootInfo, ows, msg;
      var constraint = cswProvider.chkParam(task,"constraint");
      if (typeof constraint !== "string" || constraint.trim().length === 0) return;
      constraint = constraint.trim();

      var lang = cswProvider.chkParam(task,"constraintLanguage");
      if (typeof lang === "string" && lang.trim().length > 0 &&
          lang.trim().toUpperCase() !== "FILTER") {
        msg = "CSW: Unsupported constraintLanguage: "+lang+". Only FILTER is supported.";
        ows = gs.Object.create(gs.provider.csw.OwsException);
        ows.put(task,ows.OWSCODE_InvalidParameterValue,"constraintLanguage",msg);
        return;
      }

      try {
        xmlInfo = this.xmlInfo = task.context.newXmlInfo(task,constraint);
      } catch(ex) {
        msg = "CSW: Error parsing constraint: ";
        if (ex && ex.message) msg += ex.message;
        else if (ex) msg += String(ex);
        ows = gs.Object.create(gs.provider.csw.OwsException);
        ows.put(task,ows.OWSCODE_InvalidParameterValue,"constraint",msg);
        return;
      }
      if (xmlInfo && xmlInfo.root) rootInfo = xmlInfo.getNodeInfo(xmlInfo.root);
      var rootNs = rootInfo ? rootInfo.namespaceURI : null;
      rootNs = (rootNs === null || rootNs === undefined) ? "" : String(rootNs);
      // accept ogc, fes 2.0, or an un-namespaced <Filter> (common in KVP requests)
      if (!rootInfo || rootInfo.localName !== "Filter" ||
          (rootNs.length > 0 && rootNs !== task.uris.URI_OGC && rootNs !== task.uris.URI_FES2)) {
        msg = "CSW: The constraint root element must be an OGC Filter.";
        ows = gs.Object.create(gs.provider.csw.OwsException);
        ows.put(task,ows.OWSCODE_InvalidParameterValue,"constraint",msg);
        return;
      }
      this._evaluate(xmlInfo.root,null);
    }},

    /* .............................................................................................. */

    _appendQ: {writable:true,value:function(qToAppend) {
      if (typeof qToAppend !== "string" || qToAppend.length === 0) return;
      if (typeof this.q !== "string") this.q = "";
      if (this.q.length > 0) this.q += " AND ";
      this.q += "("+qToAppend+")";
    }},

    _getPropertyLiteral: {writable:true,value:function(nodeInfo,ignoreValidation) {	
      var v, ows;
      this.xmlInfo.forEachChild(nodeInfo.node,function(childInfo){
        if (childInfo.localName === "Literal") {
          v = childInfo.nodeText;
          return "break";
        }
      });
      if (typeof v !== "string") v = "";
      v = v.trim(); // TODO ?
      if (v.length === 0 && !ignoreValidation) {
        var locator = "Literal";
        var msg = locator+" is required for "+nodeInfo.localName;
        ows = gs.Object.create(gs.provider.csw.OwsException);
        ows.put(this.task,ows.OWSCODE_InvalidParameterValue,locator,msg);
        throw new Error("OWSException");
      }
      //console.log("_getPropertyLiteral",nodeInfo.localName,v);
      return v;
    }},

    _getPropertyName: {writable:true,value:function(nodeInfo,ignoreValidation) {
      // dc:type - liveData, Format - content type, Subject - theme
      var queryables = ["anytext","id","title","apiso:title","dc:title","apiso:language","topiccategory","apiso:topiccategory","apiso:subject","apiso:type","apiso:dataorganizationname","apiso:organizationname"];
	 // console.log("queryables "+queryables);
      var realQueryables = {
        "apiso:Language": "apiso_Language_s",
		"topicCategory":"apiso_TopicCategory_s",
		"apiso:TopicCategory":"apiso_TopicCategory_s",
		"apiso:Subject":"apiso_Subject_txt",
		"apiso:Type":"apiso_Type_s",
		"apiso:Title":"title",
		"dc:title":"title",
		"apiso:OrganizationName":"apiso_OrganizationName_txt",
		"apiso:DataOrganizationName":"apiso_OrganizationName_txt"
      }
      var anytextAliases = ["","anytext","csw:anytext","format","subject"];  // #582
      if (!ignoreValidation) anytextAliases.push("dc:type");

      var name = null, lc = "", locator, ows, msg;

      this.xmlInfo.forEachChild(nodeInfo.node,function(childInfo){
        if (childInfo.localName === "PropertyName") {
          locator = "PropertyName";
          name = childInfo.nodeText;
          return "break";
        } else if (childInfo.localName === "ValueReference") {
          locator = "ValueReference";
          name = childInfo.nodeText;
          return "break";
        }
      });
      if (typeof name !== "string") name = "";
      name = name.trim();
      lc = name.toLowerCase();
	  //console.log("lc "+lc);
      msg = locator+" is required for "+nodeInfo.localName;
      if (anytextAliases.indexOf(lc) !== -1) {
        return "";
      } else if (queryables.indexOf(lc) === -1) {
        if (lc.length > 0) {
          msg = name+" is not a supported queryable.";
        }
        if (!ignoreValidation) {
          ows = gs.Object.create(gs.provider.csw.OwsException);
          ows.put(this.task,ows.OWSCODE_InvalidParameterValue,locator,msg);
          throw new Error("OWSException");
        }
      }
      if (!name) return name;
      for (var k in realQueryables) {
        if (realQueryables.hasOwnProperty(k) && k.toLowerCase() === lc) return realQueryables[k];
      }
      return name;
    }},

    /* field name for range comparisons (anytext is not allowed) */
    _getComparisonField: {writable:true,value:function(nodeInfo) {
      var name = this._getPropertyName(nodeInfo);
      if (typeof name !== "string" || name.length === 0 || name.toLowerCase() === "anytext") {
        var msg = "A specific PropertyName (not AnyText) is required for "+nodeInfo.localName;
        var ows = gs.Object.create(gs.provider.csw.OwsException);
        ows.put(this.task,ows.OWSCODE_InvalidParameterValue,"PropertyName",msg);
        throw new Error("OWSException");
      }
      if (name.toLowerCase() === "id" || name.toLowerCase() === "_id") {
        // _id is an Elasticsearch metadata field that does not support range queries
        var idMsg = "Range comparisons are not supported for the identifier property: "+nodeInfo.localName;
        var idOws = gs.Object.create(gs.provider.csw.OwsException);
        idOws.put(this.task,idOws.OWSCODE_InvalidParameterValue,"PropertyName",idMsg);
        throw new Error("OWSException");
      }
      // analyzed text fields compare tokens; use the .keyword subfield to compare whole values
      if (name === "title" || /_txt$/.test(name)) name = name+".keyword";
      return name;
    }},

    /* LowerBoundary and UpperBoundary are both required */
    _getBetweenBoundaries: {writable:true,value:function(nodeInfo) {
      var self = this, lower = null, upper = null;
      var boundaryText = function(bInfo) {
        var t = null;
        self.xmlInfo.forEachChild(bInfo.node,function(c){
          if (c.localName === "Literal") {
            t = c.nodeText;
            return "break";
          }
        });
        if (typeof t !== "string") t = bInfo.nodeText;
        return (typeof t === "string") ? t.trim() : "";
      };
      this.xmlInfo.forEachChild(nodeInfo.node,function(childInfo){
        if (childInfo.localName === "LowerBoundary") {
          lower = boundaryText(childInfo);
        } else if (childInfo.localName === "UpperBoundary") {
          upper = boundaryText(childInfo);
        }
      });
      var missing = null;
      if (!lower) missing = "LowerBoundary";
      else if (!upper) missing = "UpperBoundary";
      if (missing) {
        var msg = missing+" is required for "+nodeInfo.localName;
        var ows = gs.Object.create(gs.provider.csw.OwsException);
        ows.put(this.task,ows.OWSCODE_InvalidParameterValue,missing,msg);
        throw new Error("OWSException");
      }
      return {lower: lower, upper: upper};
    }},

    /* quote and escape a literal for a query_string clause */
    _quote: {writable:true,value:function(v) {
      if (typeof v !== "string") v = (v === null || v === undefined) ? "" : String(v);
      return "\"" + v.replace(/\\/g,"\\\\").replace(/"/g,"\\\"") + "\"";
    }},

    _getSpatialFilter: {writable:true,value:function(nodeInfo) {
      var xmlInfo = this.xmlInfo;
      var a, box, coords, envelope, lowerCorner, upperCorner, msg, ows;

      var spatialRel = null;
      var lc = nodeInfo.localName.toLowerCase();
      if (lc === "intersects" || lc === "within" ||
          lc === "contains" || lc === "disjoint") {
        spatialRel = lc;
      }

      xmlInfo.forEachChild(nodeInfo.node,function(childInfo){
        if (childInfo.localName === "Box") {
          box = childInfo.node;
          xmlInfo.forEachChild(childInfo.node,function(childInfo2){
            if (childInfo2.localName === "coordinates") {
              coords = childInfo2.nodeText;
            }
          });
        } else if (childInfo.localName === "Envelope") {
          envelope = childInfo.node;
          xmlInfo.forEachChild(childInfo.node,function(childInfo2){
            if (childInfo2.localName === "lowerCorner") {
              lowerCorner = childInfo2.nodeText;
            } else if (childInfo2.localName === "upperCorner") {
              upperCorner = childInfo2.nodeText;
            }
          });
        }
      });
      if (box) {
        if (typeof coords === "string" && coords.length > 0) {
          this.cswProvider.addOverrideParameter(this.task,"bbox",coords);
          if (typeof spatialrel === "string" && spatialrel.length > 0) {
            this.cswProvider.addOverrideParameter(this.task,"spatialRel",spatialrel);
          }
        } else {
          msg = "gml:coordinates are required for gml:Box";
          ows = gs.Object.create(gs.provider.csw.OwsException);
          ows.put(this.task,ows.OWSCODE_InvalidParameterValue,"gml:Box",msg);
        }
      } else if (envelope) {
        if (typeof lowerCorner === "string" && lowerCorner.length > 0 &&
            typeof upperCorner === "string" && upperCorner.length > 0) {
          a = lowerCorner.split(" ");
          if (a.length === 2) {
            coords = a[0]+","+a[1];
            a = upperCorner.split(" ");
            if (a.length === 2) {
              coords += ","+a[0]+","+a[1];
              this.cswProvider.addOverrideParameter(this.task,"bbox",coords);
              if (typeof spatialrel === "string" && spatialrel.length > 0) {
                this.cswProvider.addOverrideParameter(this.task,"spatialRel",spatialrel);
              }
            }
          }
        } else {
          msg = "gml:lowerCorner and gml:upperCorner are required for gml:Envelope";
          ows = gs.Object.create(gs.provider.csw.OwsException);
          ows.put(this.task,ows.OWSCODE_InvalidParameterValue,"gml:Envelope",msg);
        }
      } else {
        msg = "gml:Box or gml:Envelope is required for "+nodeInfo.localName;
        ows = gs.Object.create(gs.provider.csw.OwsException);
        ows.put(this.task,ows.OWSCODE_InvalidParameterValue,nodeInfo.localName,msg);
        throw new Error("OWSException");
      }
    }},

    _parseFilter: {writable:true,value:function(filterNode) {	
      if (!filterNode) return;
      this._parseFilterClause(filterNode);
      if (typeof this.q === "string" && this.q.length > 0) {
        this.cswProvider.addOverrideParameter(this.task,"q",this.q);
      }
      if (typeof this.ids && this.ids.length > 0) {
        this.cswProvider.addOverrideParameter(this.task,"id",this.ids);
      }
      if (typeof this.modifiedFrom === "string" && typeof this.modifiedTo === "string") {
        this.cswProvider.addOverrideParameter(this.task,"modified",this.modifiedFrom+"/"+this.modifiedTo);
      } else if (typeof this.modifiedFrom === "string") {
        this.cswProvider.addOverrideParameter(this.task,"modified",this.modifiedFrom+"/");
      } else if (typeof this.modifiedTo === "string") {
        this.cswProvider.addOverrideParameter(this.task,"modified","/"+this.modifiedTo);
      }
    }},

    _parseFilterClause: {writable:true,value:function(node, singleChildInfo) {
      var self = this, propName, literal, nodeInfo;
      
      // Process either a single child (for Or branches) or all children of node
      var processChild = function(childInfo) {
        if (childInfo.isElementNode) {
          var v, v2, ln = childInfo.localName;
          var peek = self._getPropertyName(childInfo,true);
          //console.log("ln",ln,"peek",peek);

          // modified
          var peekLc = (typeof peek === "string") ? peek.toLowerCase() : "";
          if ((peekLc === "modified" || peekLc === "dct:modified" || peekLc === "apiso:modified") &&
              (ln === "PropertyIsGreaterThan" || ln === "PropertyIsGreaterThanOrEqualTo" ||
               ln === "PropertyIsLessThan" || ln === "PropertyIsLessThanOrEqualTo" ||
               ln === "PropertyIsBetween")) {
            // emit a query-string clause so the predicate keeps its Boolean scope (And/Or/Not)
            if (ln === "PropertyIsBetween") {
              var bounds = self._getBetweenBoundaries(childInfo);
              self._appendQ("sys_modified_dt:["+self._quote(bounds.lower)+" TO "+self._quote(bounds.upper)+"]");
            } else {
              var modOps = {
                "PropertyIsGreaterThan": ">",
                "PropertyIsGreaterThanOrEqualTo": ">=",
                "PropertyIsLessThan": "<",
                "PropertyIsLessThanOrEqualTo": "<="
              };
              v = self._getPropertyLiteral(childInfo);
              self._appendQ("sys_modified_dt:"+modOps[ln]+self._quote(v));
            }
            ln = "ignore";
          }

          // liveData
          if ((peek === "dc:type") && (ln === "PropertyIsEqualTo")) {
            v = self._getPropertyLiteral(childInfo,true);
            if (typeof v === "string" && v.trim().toLowerCase() === "livedata") {
              self.cswProvider.addOverrideParameter(self.task,"type","liveData");
              ln = "ignore";
            }
          }

          if (ln === "ignore") {

          // logical clauses
          } else if (ln === "And") {
            self._parseFilterClause(childInfo.node);
          } else if (ln === "Or") {
            // Evaluate each Or branch in isolation, then combine with OR
            var oldQ = self.q, oldIds = self.ids;
            var oldModifiedFrom = self.modifiedFrom, oldModifiedTo = self.modifiedTo;
            var orClauses = [];

            self.xmlInfo.forEachChild(childInfo.node, function(orChildInfo) {
              if (!orChildInfo.isElementNode) return;

              // Reset state for this branch
              self.q = null;
              self.ids = [];
              self.modifiedFrom = oldModifiedFrom;
              self.modifiedTo = oldModifiedTo;

              // Parse the branch
              self._parseFilterClause(orChildInfo.node ? orChildInfo.node : childInfo.node, orChildInfo);

              // Collect branch results
              var branchClauses = [];
              if (typeof self.q === "string" && self.q.length > 0) {
                branchClauses.push("(" + self.q + ")");
              }
              if (Array.isArray(self.ids) && self.ids.length > 0) {
                branchClauses.push("(id:(" + self.ids.join(" OR ") + "))");
              }
              if (branchClauses.length > 0) {
                orClauses.push("(" + branchClauses.join(" AND ") + ")");
              }

              // Check for unsupported side effects (modified date changes)
              if (self.modifiedFrom !== oldModifiedFrom || self.modifiedTo !== oldModifiedTo) {
                self._throwUnsupportedOperator(childInfo);
              }
            });

            // Restore original state and append combined OR clause
            self.q = oldQ;
            self.ids = oldIds;
            self.modifiedFrom = oldModifiedFrom;
            self.modifiedTo = oldModifiedTo;

            if (orClauses.length > 0) {
              self._appendQ(orClauses.join(" OR "));
            }
          } else if (ln === "Not") {
            var oldQ = self.q, oldIds = self.ids;
            var oldModifiedFrom = self.modifiedFrom, oldModifiedTo = self.modifiedTo;
            var negatedQ = null, negatedIds = [], negatedClauses = [];

            self.q = null;
            self.ids = [];
            self._parseFilterClause(childInfo.node);
            negatedQ = self.q;
            negatedIds = self.ids;
            var negatedModifiedFrom = self.modifiedFrom, negatedModifiedTo = self.modifiedTo;

            self.q = oldQ;
            self.ids = oldIds;
            self.modifiedFrom = oldModifiedFrom;
            self.modifiedTo = oldModifiedTo;

            // Not over modified/date range is not currently representable by the target parameters.
            if (negatedModifiedFrom !== oldModifiedFrom || negatedModifiedTo !== oldModifiedTo) {
              self._throwUnsupportedOperator(childInfo);
            }

            if (typeof negatedQ === "string" && negatedQ.length > 0) {
              negatedClauses.push("("+negatedQ+")");
            }
            if (Array.isArray(negatedIds) && negatedIds.length > 0) {
              negatedClauses.push("(id:("+negatedIds.join(" OR ")+"))");
            }
            if (negatedClauses.length > 0) {
              self._appendQ("NOT ("+negatedClauses.join(" AND ")+")");
            }

          // property clauses
          } else if (ln === "PropertyIsBetween") {
            propName = self._getComparisonField(childInfo);
            var bnds = self._getBetweenBoundaries(childInfo);
            self._appendQ(propName+":["+self._quote(bnds.lower)+" TO "+self._quote(bnds.upper)+"]");
          } else if (ln === "PropertyIsEqualTo") {
            propName = self._getPropertyName(childInfo);
            v = self._getPropertyLiteral(childInfo);
            if (propName.toLowerCase() === "id") {
              self.ids.push(v);
            } else {
              if (propName.length > 0 && propName.toLowerCase() !== "anytext") {
                v = propName+":("+v+")";
              }
              self._appendQ(v);
            }
          } else if (ln === "PropertyIsGreaterThan" || ln === "PropertyIsGreaterThanOrEqualTo" ||
                     ln === "PropertyIsLessThan" || ln === "PropertyIsLessThanOrEqualTo") {
            var ops = {
              "PropertyIsGreaterThan": ">",
              "PropertyIsGreaterThanOrEqualTo": ">=",
              "PropertyIsLessThan": "<",
              "PropertyIsLessThanOrEqualTo": "<="
            };
            propName = self._getComparisonField(childInfo);
            v = self._getPropertyLiteral(childInfo);
            self._appendQ(propName+":"+ops[ln]+self._quote(v));
          } else if (ln === "PropertyIsLike") {
            propName = self._getPropertyName(childInfo);
            v = self._getPropertyLiteral(childInfo);
            if (propName.length > 0 && propName.toLowerCase() !== "anytext") {
              v = propName+":("+v+")";
            }
            self._appendQ(v);
          } else if (ln === "PropertyIsNotEqualTo") {
            propName = self._getPropertyName(childInfo);
            v = self._getPropertyLiteral(childInfo);
            if (propName.length > 0 && propName.toLowerCase() !== "anytext") {
              v = propName+":("+v+")";
            }
            self._appendQ("NOT ("+v+")");
          } else if (ln === "PropertyIsNull") {
            self._throwUnsupportedOperator(childInfo);


          // spatial clauses
          } else if (ln === "BBOX") {
            self._getSpatialFilter(childInfo);
          } else if (ln === "Beyond") {
            self._throwUnsupportedOperator(childInfo);
          } else if (ln === "Contains") {
            self._throwUnsupportedOperator(childInfo);
          } else if (ln === "Crosses") {
            self._throwUnsupportedOperator(childInfo);
          } else if (ln === "Disjoint") {
            self._throwUnsupportedOperator(childInfo);
          } else if (ln === "DWithin") {
            self._throwUnsupportedOperator(childInfo);
          } else if (ln === "Equals") {
            self._throwUnsupportedOperator(childInfo);
          } else if (ln === "Intersects") {
            self._getSpatialFilter(childInfo);
          } else if (ln === "Overlaps") {
            self._throwUnsupportedOperator(childInfo);
          } else if (ln === "Touches") {
            self._throwUnsupportedOperator(childInfo);
          } else if (ln === "Within") {
            self._getSpatialFilter(childInfo);

          } else {
            self._throwUnsupportedOperator(childInfo);
          }
        }
      };
      
      // If singleChildInfo provided, process just that child; otherwise iterate all children
      if (singleChildInfo) {
        processChild(singleChildInfo);
      } else {
        this.xmlInfo.forEachChild(node, function(childInfo) {
          processChild(childInfo);
        });
      }
    }},

    _parseSortBy: {writable:true,value:function(sortByNode) {
      var a = [], sortField, sortOrder, xmlInfo = this.xmlInfo;
      xmlInfo.forEachChild(sortByNode,function(childInfo){
        if (childInfo.localName === "SortProperty") {
          sortField = sortOrder = null;
          xmlInfo.forEachChild(childInfo.node,function(childInfo2){
            if (childInfo2.localName === "PropertyName") {
              sortField = childInfo2.nodeText;
            } else if (childInfo2.localName === "SortOrder") {
              sortOrder = childInfo2.nodeText;
            }
          });
          if (typeof sortField == "string" && sortField.trim().length > 0) {
            sortField = sortField.trim();
            if (typeof sortOrder === "string" &&
               (sortOrder.trim().toLowerCase() === "asc" ||
                sortOrder.trim().toLowerCase() === "desc")) {
              sortField += ":"+sortOrder.trim().toLowerCase();
            }
            a.push(sortField);
          }
        }
      });
      if (a.length > 0) {
        this.cswProvider.addOverrideParameter(this.task,"sort",a);
      }
    }},

    _throwUnsupportedOperator: {writable:true,value:function(nodeInfo) {
      var locator = nodeInfo.localName;
      var msg = "Operator "+nodeInfo.nodeName+" is not supported.";
      var ows = gs.Object.create(gs.provider.csw.OwsException);
      ows.put(this.task,ows.OWSCODE_InvalidParameterValue,locator,msg);
      throw new Error("OWSException");
    }}

  });

}());