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
package com.esri.geoportal.service.rest;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import com.esri.geoportal.base.util.exception.InvalidParameterException;
import com.esri.geoportal.context.AppResponse;
import com.esri.geoportal.context.AppUser;
import com.esri.geoportal.context.GeoportalContext;
import com.esri.geoportal.lib.elastic.http.request.SetCollectionsRequest;
import com.esri.geoportal.lib.elastic.http.request.DeleteItemRequest;
import com.esri.geoportal.lib.elastic.http.request.DeleteItemsRequest;
import com.esri.geoportal.lib.elastic.http.request.GetItemRequest;
import com.esri.geoportal.lib.elastic.http.request.GetMetadataRequest;
import com.esri.geoportal.lib.elastic.http.request.PublishMetadataRequest;
import com.esri.geoportal.lib.elastic.http.request.RealiasRequest;
import com.esri.geoportal.lib.elastic.http.request.ReindexRequest;
import com.esri.geoportal.lib.elastic.http.request.SetAccessRequest;
import com.esri.geoportal.lib.elastic.http.request.SetApprovalStatusRequest;
import com.esri.geoportal.lib.elastic.http.request.SetFieldRequest;
import com.esri.geoportal.lib.elastic.http.request.SetOwnerRequest;
import com.esri.geoportal.lib.elastic.http.request.TransformMetadataRequest;
import com.esri.geoportal.lib.elastic.request.ValidateMetadataRequest;
import com.esri.geoportal.search.SearchRequest;
import com.esri.geoportal.search.StacHelper;

import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.Parameter;
import io.swagger.v3.oas.annotations.enums.ParameterIn;
import io.swagger.v3.oas.annotations.media.ArraySchema;
import io.swagger.v3.oas.annotations.media.Content;
import io.swagger.v3.oas.annotations.media.ExampleObject;
import io.swagger.v3.oas.annotations.media.Schema;
import io.swagger.v3.oas.annotations.parameters.RequestBody;
import io.swagger.v3.oas.annotations.responses.ApiResponse;
import io.swagger.v3.oas.annotations.tags.Tag;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.ws.rs.Consumes;
import jakarta.ws.rs.DELETE;
import jakarta.ws.rs.GET;
import jakarta.ws.rs.POST;
import jakarta.ws.rs.PUT;
import jakarta.ws.rs.Path;
import jakarta.ws.rs.PathParam;
import jakarta.ws.rs.Produces;
import jakarta.ws.rs.QueryParam;
import jakarta.ws.rs.container.AsyncResponse;
import jakarta.ws.rs.container.Suspended;
import jakarta.ws.rs.core.Context;
import jakarta.ws.rs.core.MediaType;
import jakarta.ws.rs.core.MultivaluedMap;
import jakarta.ws.rs.core.Response;
import jakarta.ws.rs.core.SecurityContext;
import jakarta.ws.rs.core.Response.Status;
import net.minidev.json.JSONArray;
import net.minidev.json.JSONObject;
import net.minidev.json.JSONValue;

/**
 * Handles /rest/metadata/* requests.
 */
@Tag(name = "REST")
@Path("/metadata")
public class MetadataService {
	private static final Logger LOGGER = LoggerFactory.getLogger(MetadataService.class);

  /* OpenAPI documentation constants */
  static final String DOC_PRETTY = "For an indented response";
  static final String DOC_ID = "The item id";
  static final String DOC_SEL_ID = "Apply to this item id only (field: _id)";
  static final String DOC_SEL_OWNER = "Apply to all items owned by this user (field: sys_owner_s)";
  static final String DOC_SEL_SRCURI = "Apply to all items associated with this harvesting uri (field: src_source_uri_s)";
  static final String DOC_SEL_SRCREF = "Apply to all items associated with this harvesting reference (field: src_source_ref_s)";
  static final String DOC_SEL_TASKREF = "Apply to all items associated with this harvesting task reference (field: src_task_ref_s)";
  static final String DOC_QUERY_BODY = "Optional: apply to all items matching the supplied query (JSON Elasticsearch Query DSL)";
  static final String DOC_QUERY_EXAMPLE = "{\"query\":{\"term\":{\"fileid\":\"myfileid\"}}}";
  static final String DOC_PUBLISH = "Content can be supplied as either:<ul>"
      + "<li>an XML document representing the metadata for the item</li>"
      + "<li>a JSON document representing the item (use xml='xmlString' to supply the metadata)</li></ul>";
  
  /*
   * @Deprecated use SetOwnerRequest
   */
  @PUT
  @Path("/bulk/changeOwner")
  @Operation(operationId = "bulkChangeOwner", deprecated = true,
      summary = "Deprecated: use PUT /rest/metadata/setOwner")
  public Response bulkChangeOwner(
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      @QueryParam("owner") String owner, 
      @QueryParam("newOwner") String newOwner, 
      @Parameter(description = DOC_PRETTY) @QueryParam("pretty") boolean pretty) {
    return (new AppResponse()).buildDeprecated("Deprecated endpoint: use /rest/metadata/setOwner");
  }
  
  @DELETE
  @Path("/deleteItems")
  @Operation(operationId = "deleteItems",
      summary = "Delete one or more items.",
      description = "Requires a Publisher role. Selects items by id, owner, harvesting source/task, or by an Elasticsearch query supplied within the body.",
      parameters = {
        @Parameter(name = "id", in = ParameterIn.QUERY, description = DOC_SEL_ID),
        @Parameter(name = "owner", in = ParameterIn.QUERY, description = DOC_SEL_OWNER),
        @Parameter(name = "sourceUri", in = ParameterIn.QUERY, description = DOC_SEL_SRCURI),
        @Parameter(name = "sourceRef", in = ParameterIn.QUERY, description = DOC_SEL_SRCREF),
        @Parameter(name = "taskRef", in = ParameterIn.QUERY, description = DOC_SEL_TASKREF)
      },
      requestBody = @RequestBody(description = DOC_QUERY_BODY,
          content = @Content(mediaType = MediaType.APPLICATION_JSON,
              schema = @Schema(ref = "ElasticQuery"),
              examples = @ExampleObject(value = DOC_QUERY_EXAMPLE))))
  public Response delDeleteItems(
      String body,
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      @Parameter(description = DOC_PRETTY) @QueryParam("pretty") boolean pretty) {
    AppUser user = new AppUser(hsr,sc);
    return this.deleteItems(user,pretty,hsr,body);
  }
  
  @PUT
  @Path("/deleteItems")
  @Operation(operationId = "deleteItemsUsingPut",
      summary = "Delete one or more items (PUT alternative).",
      description = "Same as DELETE /rest/metadata/deleteItems. Requires a Publisher role.",
      parameters = {
        @Parameter(name = "id", in = ParameterIn.QUERY, description = DOC_SEL_ID),
        @Parameter(name = "owner", in = ParameterIn.QUERY, description = DOC_SEL_OWNER),
        @Parameter(name = "sourceUri", in = ParameterIn.QUERY, description = DOC_SEL_SRCURI),
        @Parameter(name = "sourceRef", in = ParameterIn.QUERY, description = DOC_SEL_SRCREF),
        @Parameter(name = "taskRef", in = ParameterIn.QUERY, description = DOC_SEL_TASKREF)
      },
      requestBody = @RequestBody(description = DOC_QUERY_BODY,
          content = @Content(mediaType = MediaType.APPLICATION_JSON,
              schema = @Schema(ref = "ElasticQuery"),
              examples = @ExampleObject(value = DOC_QUERY_EXAMPLE))))
  public Response putDeleteItems(
      String body,
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      @Parameter(description = DOC_PRETTY) @QueryParam("pretty") boolean pretty) {
    AppUser user = new AppUser(hsr,sc);
    return this.deleteItems(user,pretty,hsr,body);
  }
  
  @DELETE 
  @Path("/item/{id}")
  @Operation(operationId = "deleteItem",
      summary = "Delete an item.",
      description = "Only the item owner (or an Admin) can delete an item.")
  public Response delete(
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      @Parameter(description = DOC_ID) @PathParam("id") String id, 
      @Parameter(description = DOC_PRETTY) @QueryParam("pretty") boolean pretty) {
    AppUser user = new AppUser(hsr,sc);
    return this.deleteItem(user,pretty,id);
  }
  
  @GET 
  @Path("/item/{id}")
  @Operation(operationId = "getItem",
      summary = "Get an item.",
      responses = @ApiResponse(responseCode = "200", description = "The item",
          content = @Content(mediaType = MediaType.APPLICATION_JSON)))
  public Response get(
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      @Parameter(description = DOC_ID) @PathParam("id") String id,
      @Parameter(description = DOC_PRETTY) @QueryParam("pretty") boolean pretty,
      @Parameter(description = "The response format", schema = @Schema(allowableValues = {"json","atom","csw"}))
      @QueryParam("f") String f,
      @Parameter(description = "true if the metadata xml should be included as a json property",
          schema = @Schema(type = "boolean", defaultValue = "false"))
      @QueryParam("includeMetadata") String incl) {
    //System.err.println("MetadataService.getItem");
    //boolean inclIsFalse = (incl != null && incl.equalsIgnoreCase("false"));
    //boolean includeMetadata = !inclIsFalse;
    boolean inclIsTrue = (incl != null && incl.equalsIgnoreCase("true"));
    boolean includeMetadata = inclIsTrue;
    AppUser user = new AppUser(hsr,sc);
    return this.getItem(user,pretty,id,f,includeMetadata);
  }
  
  @GET 
  @Path("/item/{id}/xml")
  @Operation(operationId = "getItemXml",
      summary = "Get the metadata XML for an item.",
      responses = @ApiResponse(responseCode = "200", description = "The metadata document",
          content = @Content(mediaType = MediaType.APPLICATION_XML)))
  public Response getXml(
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      @Parameter(description = DOC_ID) @PathParam("id") String id) {
    AppUser user = new AppUser(hsr,sc);
    return this.getMetadata(user,id);
  }
  
  @GET 
  @Path("/item/{id}/html")
  @Operation(operationId = "getItemHtml",
      summary = "Get the HTML details for an item.",
      description = "Transformed from the metadata XML.",
      responses = @ApiResponse(responseCode = "200", description = "The metadata details",
          content = @Content(mediaType = MediaType.TEXT_HTML)))
  public Response getHtml(
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      @Parameter(description = DOC_ID) @PathParam("id") String id) {
    AppUser user = new AppUser(hsr,sc);
    boolean pretty = false;
    return this.transformMetadata(user,pretty,true,id,null,null);
  }
  
  @PUT
  @Path("/item")
  @Operation(operationId = "publishItem",
      summary = "Publish an item.",
      description = "Requires a Publisher role. " + DOC_PUBLISH,
      requestBody = @RequestBody(required = true, description = "The metadata document or item",
          content = {
            @Content(mediaType = MediaType.APPLICATION_XML, schema = @Schema(type = "string")),
            @Content(mediaType = MediaType.APPLICATION_JSON, schema = @Schema(type = "object"))
          }),
      responses = @ApiResponse(responseCode = "200", description = "Successful operation",
          content = @Content(mediaType = MediaType.APPLICATION_JSON)))
  public Response put(
      String body,
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      @Parameter(description = DOC_PRETTY) @QueryParam("pretty") boolean pretty,
      @Parameter(description = "Returns immediately if true (the item is published in the background)")
      @QueryParam("async") boolean async) {
    //System.err.println("request-count="+requestCount.getAndIncrement()+" ...");
    AppUser user = new AppUser(hsr,sc);
    if (async) {
      new Thread(() -> {
        this.publishMetadata(user,pretty,null,body);
      }).start();
      String json = "{\"async\": true}";
      return Response.ok(json).type(MediaType.APPLICATION_JSON_TYPE).build();
    } else {
      return this.publishMetadata(user,pretty,null,body);
    }
  }
  
  @PUT
  @Path("/item/{id}")
  @Operation(operationId = "publishItemWithId",
      summary = "Publish or update an item using the supplied identifier.",
      description = "Requires a Publisher role. Only the item owner (or an Admin) can update an item. " + DOC_PUBLISH,
      requestBody = @RequestBody(required = true, description = "The metadata document or item",
          content = {
            @Content(mediaType = MediaType.APPLICATION_XML, schema = @Schema(type = "string")),
            @Content(mediaType = MediaType.APPLICATION_JSON, schema = @Schema(type = "object"))
          }),
      responses = @ApiResponse(responseCode = "200", description = "Successful operation",
          content = @Content(mediaType = MediaType.APPLICATION_JSON)))
  public Response putWithId(
      String body,
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      @Parameter(description = DOC_ID) @PathParam("id") String id, 
      @Parameter(description = DOC_PRETTY) @QueryParam("pretty") boolean pretty) {
    AppUser user = new AppUser(hsr,sc);
    return this.publishMetadata(user,pretty,id,body);
  }
  
  @PUT
  @Path("/item/{id}/owner/{newOwner}")
  @Operation(operationId = "putItemOwner", deprecated = true,
      summary = "Deprecated: use PUT /rest/metadata/setOwner")
  public Response putOwner(
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      @PathParam("id") String id, 
      @PathParam("newOwner") String newOwner, 
      @Parameter(description = DOC_PRETTY) @QueryParam("pretty") boolean pretty) {
    return (new AppResponse()).buildDeprecated("Deprecated endpoint: use /rest/metadata/setOwner");
  }
  
  @GET 
  @Path("/realias")
  @Operation(operationId = "realias",
      summary = "Reset the index associated with the 'metadata' alias.",
      description = "Requires an Admin role. The active Elasticsearch index is determined by an Elasticsearch alias "
          + "(alias 'metadata' initially pointing to an index named 'metadata_v1').")
  public Response realiasUsingGet(
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      @Parameter(description = DOC_PRETTY) @QueryParam("pretty") boolean pretty,
      @Parameter(description = "The index to associate with the 'metadata' alias", required = true)
      @QueryParam("indexName") String indexName) {
    AppUser user = new AppUser(hsr,sc);
    return this.realias(user,pretty,indexName);
  }
  
  @GET 
  @Path("/reindex")
  @Operation(operationId = "reindex",
      summary = "Re-index content.",
      description = "Requires an Admin role. This operation may require a different approach for very large indexes.")
  public Response reindexUsingGet(
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      @Parameter(description = DOC_PRETTY) @QueryParam("pretty") boolean pretty,
      @Parameter(description = "The source index", required = true) @QueryParam("fromIndexName") String fromIndexName,
      @Parameter(description = "The destination index", required = true) @QueryParam("toIndexName") String toIndexName,
      @Parameter(description = "A cue for the version of the from index (not currently used)")
      @QueryParam("fromVersionCue") String fromVersionCue) {
    AppUser user = new AppUser(hsr,sc);
    return this.reindex(user,pretty,fromIndexName,toIndexName,fromVersionCue);
  }
  
  @GET
  @Path("/search")
  @Operation(operationId = "search",
      summary = "Search for items.",
      description = "Same parameters as the OpenSearch endpoint (GET /opensearch). Example: rest/metadata/search?q=*:*",
      parameters = {
        @Parameter(name = "f", in = ParameterIn.QUERY, description = "The response format",
            schema = @Schema(allowableValues = {"json","atom","csw","rss","csv","kml","eros","json-source"}, defaultValue = "json")),
        @Parameter(name = "q", in = ParameterIn.QUERY, description = "The search terms"),
        @Parameter(name = "start", in = ParameterIn.QUERY, description = "The starting index (1 is the first)", schema = @Schema(type = "integer", minimum = "1")),
        @Parameter(name = "num", in = ParameterIn.QUERY, description = "The number of items to return", schema = @Schema(type = "integer", minimum = "0")),
        @Parameter(name = "bbox", in = ParameterIn.QUERY, description = "The bounding envelope WGS84 (bbox=xmin,ymin,xmax,ymax)"),
        @Parameter(name = "spatialRel", in = ParameterIn.QUERY, description = "The spatial relationship for the bbox filter", schema = @Schema(allowableValues = {"intersects","within"})),
        @Parameter(name = "time", in = ParameterIn.QUERY, description = "The time period for the resource (time=start/end) (ISO 8601)"),
        @Parameter(name = "modified", in = ParameterIn.QUERY, description = "The modified date for the item (modified=start/end) (ISO 8601)"),
        @Parameter(name = "id", in = ParameterIn.QUERY, description = "An item id (multiples allowed: id=&id=&id=)", array = @ArraySchema(schema = @Schema(type = "string"))),
        @Parameter(name = "type", in = ParameterIn.QUERY, description = "An item type (multiples allowed: type=&type=&type=)", array = @ArraySchema(schema = @Schema(type = "string"))),
        @Parameter(name = "filter", in = ParameterIn.QUERY, description = "A secondary filter (search terms)"),
        @Parameter(name = "sort", in = ParameterIn.QUERY, description = "The sort option (e.g. sort=title:asc&sort=modified:desc)", array = @ArraySchema(schema = @Schema(type = "string"))),
        @Parameter(name = "target", in = ParameterIn.QUERY, description = "The target catalog, a JSON structure (object or array) with the properties: url, type (geoportal|portal|csw2|csw3) and profile (e.g. CSW2_Geoportal1)"),
        @Parameter(name = "pretty", in = ParameterIn.QUERY, description = DOC_PRETTY, schema = @Schema(type = "boolean"))
      })
  public void search1(@Suspended final AsyncResponse asyncResponse,
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr) {
    AppUser user = new AppUser(hsr,sc);
    new SearchRequest(asyncResponse,user).execute(hsr);
  }
  
  @POST
  @Path("/search")
  @Consumes({MediaType.APPLICATION_FORM_URLENCODED})
  @Operation(operationId = "searchUsingPost",
      summary = "Search for items (POST).",
      description = "Search parameters can be supplied as form parameters (see GET /rest/metadata/search), "
          + "or an Elasticsearch Query DSL can be supplied as a JSON body (aggregations are supported).")
  public void search2(@Suspended final AsyncResponse asyncResponse,
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      MultivaluedMap<String, String> requestParams) {
    AppUser user = new AppUser(hsr,sc);
    new SearchRequest(asyncResponse,user).execute(hsr);
  }
  
  @POST
  @Path("/search")
  @Consumes({MediaType.APPLICATION_JSON,MediaType.TEXT_PLAIN,MediaType.WILDCARD})
  @Operation(requestBody = @RequestBody(description = "Elasticsearch Query DSL",
      content = @Content(mediaType = MediaType.APPLICATION_JSON, schema = @Schema(ref = "ElasticQuery"),
          examples = @ExampleObject(value = "{\"query\":{\"term\":{\"sys_owner_s\":\"me\"}},\"aggregations\":{\"myKey\":{\"terms\":{\"field\":\"keywords_s\"}}}}"))))
  public void search3(@Suspended final AsyncResponse asyncResponse,
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      String body) {
    AppUser user = new AppUser(hsr,sc);
    new SearchRequest(asyncResponse,user).execute(hsr,body);
  }
  
  @PUT
  @Path("/setAccess")
  @Operation(operationId = "setAccess",
      summary = "Set the access level for one or more items (fields: sys_access_s and sys_access_groups_s).",
      description = "Only available if supportsGroupBasedAccess is set to true within app-context.xml.",
      parameters = {
        @Parameter(name = "access", in = ParameterIn.QUERY, required = true, description = "The access level",
            schema = @Schema(allowableValues = {"public","private"})),
        @Parameter(name = "group", in = ParameterIn.QUERY, description = "The group key, can be supplied multiple times (e.g. ?access=private&group=a&group=b&group=c)",
            array = @ArraySchema(schema = @Schema(type = "string"))),
        @Parameter(name = "id", in = ParameterIn.QUERY, description = DOC_SEL_ID),
        @Parameter(name = "owner", in = ParameterIn.QUERY, description = DOC_SEL_OWNER),
        @Parameter(name = "sourceUri", in = ParameterIn.QUERY, description = DOC_SEL_SRCURI),
        @Parameter(name = "sourceRef", in = ParameterIn.QUERY, description = DOC_SEL_SRCREF),
        @Parameter(name = "taskRef", in = ParameterIn.QUERY, description = DOC_SEL_TASKREF)
      },
      requestBody = @RequestBody(description = DOC_QUERY_BODY,
          content = @Content(mediaType = MediaType.APPLICATION_JSON, schema = @Schema(ref = "ElasticQuery"),
              examples = @ExampleObject(value = DOC_QUERY_EXAMPLE))))
  public Response setAccess(
      String body,
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      @Parameter(description = DOC_PRETTY) @QueryParam("pretty") boolean pretty) {
    AppUser user = new AppUser(hsr,sc);
    try {
      SetAccessRequest request = GeoportalContext.getInstance().getBean(
          "request.SetAccessRequest",SetAccessRequest.class);
      request.init(user,pretty);
      request.setParameterMap(hsr.getParameterMap());
      request.setBody(body);
      AppResponse response = request.execute();
      return response.build();
    } catch (Throwable t) {
      return this.writeException(t,pretty);
    }
  }
  
  @PUT
  @Path("/setApprovalStatus")
  @Operation(operationId = "setApprovalStatus",
      summary = "Set the approval status for one or more items (field: sys_approval_status_s).",
      description = "Requires an Admin role. Only available if supportsApprovalStatus is set to true within app-context.xml.",
      parameters = {
        @Parameter(name = "approvalStatus", in = ParameterIn.QUERY, required = true, description = "The new approval status",
            schema = @Schema(allowableValues = {"approved","reviewed","disapproved","incomplete","posted","draft"})),
        @Parameter(name = "id", in = ParameterIn.QUERY, description = DOC_SEL_ID),
        @Parameter(name = "owner", in = ParameterIn.QUERY, description = DOC_SEL_OWNER),
        @Parameter(name = "sourceUri", in = ParameterIn.QUERY, description = DOC_SEL_SRCURI),
        @Parameter(name = "sourceRef", in = ParameterIn.QUERY, description = DOC_SEL_SRCREF),
        @Parameter(name = "taskRef", in = ParameterIn.QUERY, description = DOC_SEL_TASKREF)
      },
      requestBody = @RequestBody(description = DOC_QUERY_BODY,
          content = @Content(mediaType = MediaType.APPLICATION_JSON, schema = @Schema(ref = "ElasticQuery"),
              examples = @ExampleObject(value = DOC_QUERY_EXAMPLE))))
  public Response setApprovalStatus(
      String body,
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      @Parameter(description = DOC_PRETTY) @QueryParam("pretty") boolean pretty) {
    AppUser user = new AppUser(hsr,sc);
    try {
      SetApprovalStatusRequest request = GeoportalContext.getInstance().getBean(
          "request.SetApprovalStatusRequest",SetApprovalStatusRequest.class);
      request.init(user,pretty);
      request.setParameterMap(hsr.getParameterMap());
      request.setBody(body);
      AppResponse response = request.execute();
      return response.build();
    } catch (Throwable t) {
      return this.writeException(t,pretty);
    }
  }
  
  @PUT
  @Path("/setCollections")
  @Operation(operationId = "setCollections",
      summary = "Set the collections for one or more items (field: sys_collections_s).",
      description = "Only available if supportsCollections is set to true within app-context.xml.",
      parameters = {
        @Parameter(name = "collections", in = ParameterIn.QUERY, description = "Comma separated list of collection ids", example = "collection1,collection2"),
        @Parameter(name = "id", in = ParameterIn.QUERY, description = DOC_SEL_ID),
        @Parameter(name = "owner", in = ParameterIn.QUERY, description = DOC_SEL_OWNER),
        @Parameter(name = "sourceUri", in = ParameterIn.QUERY, description = DOC_SEL_SRCURI),
        @Parameter(name = "sourceRef", in = ParameterIn.QUERY, description = DOC_SEL_SRCREF),
        @Parameter(name = "taskRef", in = ParameterIn.QUERY, description = DOC_SEL_TASKREF)
      },
      requestBody = @RequestBody(description = DOC_QUERY_BODY,
          content = @Content(mediaType = MediaType.APPLICATION_JSON, schema = @Schema(ref = "ElasticQuery"),
              examples = @ExampleObject(value = DOC_QUERY_EXAMPLE))))
  public Response setCollections(
      String body,
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      @Parameter(description = DOC_PRETTY) @QueryParam("pretty") boolean pretty) {
    AppUser user = new AppUser(hsr,sc);
    try {
      SetCollectionsRequest request = GeoportalContext.getInstance().getBean(
          "request.SetCollectionsRequest",SetCollectionsRequest.class);
      request.init(user,pretty);
      request.setParameterMap(hsr.getParameterMap());
      request.setBody(body);
      AppResponse response = request.execute();
      return response.build();
    } catch (Throwable t) {
      return this.writeException(t,pretty);
    }
  }
  
  @PUT
  @Path("/setField")
  @Operation(operationId = "setField",
      summary = "Set a field value for one or more items.",
      description = "Only available if appui.edit.setField.allow is true (config.properties). sys_ and src_ fields cannot be set.",
      parameters = {
        @Parameter(name = "field", in = ParameterIn.QUERY, required = true, description = "The field name", example = "myField_s"),
        @Parameter(name = "value", in = ParameterIn.QUERY, required = true, allowEmptyValue = true, description = "The value (a JSON array or object is supported; an empty string or the literal 'null' clears the field)"),
        @Parameter(name = "id", in = ParameterIn.QUERY, description = DOC_SEL_ID),
        @Parameter(name = "owner", in = ParameterIn.QUERY, description = DOC_SEL_OWNER),
        @Parameter(name = "sourceUri", in = ParameterIn.QUERY, description = DOC_SEL_SRCURI),
        @Parameter(name = "sourceRef", in = ParameterIn.QUERY, description = DOC_SEL_SRCREF),
        @Parameter(name = "taskRef", in = ParameterIn.QUERY, description = DOC_SEL_TASKREF)
      },
      requestBody = @RequestBody(description = DOC_QUERY_BODY,
          content = @Content(mediaType = MediaType.APPLICATION_JSON, schema = @Schema(ref = "ElasticQuery"),
              examples = @ExampleObject(value = DOC_QUERY_EXAMPLE))))
  public Response setField(
      String body,
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      @Parameter(description = DOC_PRETTY) @QueryParam("pretty") boolean pretty) {
    AppUser user = new AppUser(hsr,sc);
    try {
      SetFieldRequest request = GeoportalContext.getInstance().getBean(
          "request.SetFieldRequest",SetFieldRequest.class);
      request.init(user,pretty);
      request.setParameterMap(hsr.getParameterMap());
      request.setBody(body);
      AppResponse response = request.execute();
      return response.build();
    } catch (Throwable t) {
      return this.writeException(t,pretty);
    }
  }
  
  @PUT
  @Path("/setOwner")
  @Operation(operationId = "setOwner",
      summary = "Set the owner for one or more items (field: sys_owner_s).",
      description = "Requires an Admin role.",
      parameters = {
        @Parameter(name = "newOwner", in = ParameterIn.QUERY, required = true, description = "The new owner"),
        @Parameter(name = "id", in = ParameterIn.QUERY, description = DOC_SEL_ID),
        @Parameter(name = "owner", in = ParameterIn.QUERY, description = DOC_SEL_OWNER),
        @Parameter(name = "sourceUri", in = ParameterIn.QUERY, description = DOC_SEL_SRCURI),
        @Parameter(name = "sourceRef", in = ParameterIn.QUERY, description = DOC_SEL_SRCREF),
        @Parameter(name = "taskRef", in = ParameterIn.QUERY, description = DOC_SEL_TASKREF)
      },
      requestBody = @RequestBody(description = DOC_QUERY_BODY,
          content = @Content(mediaType = MediaType.APPLICATION_JSON, schema = @Schema(ref = "ElasticQuery"),
              examples = @ExampleObject(value = DOC_QUERY_EXAMPLE))))
  public Response setOwner(
      String body,
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      @Parameter(description = DOC_PRETTY) @QueryParam("pretty") boolean pretty) {
    AppUser user = new AppUser(hsr,sc);
    try {
      SetOwnerRequest request = GeoportalContext.getInstance().getBean(
          "request.SetOwnerRequest",SetOwnerRequest.class);
      request.init(user,pretty);
      request.setParameterMap(hsr.getParameterMap());
      request.setBody(body);
      AppResponse response = request.execute();
      return response.build();
    } catch (Throwable t) {
      return this.writeException(t,pretty);
    }
  }
  
  @POST 
  @Path("/transform")
  @Operation(operationId = "transform",
      summary = "Transform an XML document.",
      requestBody = @RequestBody(required = true, description = "The XML document",
          content = @Content(mediaType = MediaType.APPLICATION_XML, schema = @Schema(type = "string"))),
      responses = @ApiResponse(responseCode = "200", description = "The transformed document (content type varies with the xslt)",
          content = @Content(mediaType = MediaType.WILDCARD)))
  public Response transformUsingPost(
      String xml,
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      @Parameter(description = "The name of the xslt", required = true) @QueryParam("xslt") String xslt) {
    AppUser user = new AppUser(hsr,sc);
    boolean pretty = false;
    return this.transformMetadata(user,pretty,false,null,xml,xslt);
  }
  
  /*
  @PUT 
  @Path("/transform")
  public Response transformUsingPut(
      String xml,
      @Context SecurityContext sc,
      @QueryParam("xslt") String xslt) {
    AppUser user = new AppUser(sc);
    boolean pretty = false;
    return this.transformMetadata(user,pretty,false,null,xml,xslt);
  }
  */
  
  @POST 
  @Path("/validate")
  @Operation(operationId = "validate",
      summary = "Validate a metadata document.",
      requestBody = @RequestBody(required = true, description = "The XML metadata document",
          content = @Content(mediaType = MediaType.APPLICATION_XML, schema = @Schema(type = "string"))),
      responses = @ApiResponse(responseCode = "200", description = "The validation result",
          content = @Content(mediaType = MediaType.APPLICATION_JSON)))
  public Response validateUsingPost(
      String xml,
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      @Parameter(description = DOC_PRETTY) @QueryParam("pretty") boolean pretty) {
    AppUser user = new AppUser(hsr,sc);
    return this.validateMetadata(user,pretty,xml);
  }
  
  /*
  @PUT 
  @Path("/validate")
  public Response validateUsingPut(
      String xml,
      @Context SecurityContext sc,
      @QueryParam("pretty") boolean pretty) {
    AppUser user = new AppUser(sc);
    return this.validateMetadata(user,pretty,xml);
  }
  */
  
  /** ======================================================================= */
  
  /**
   * Delete an item.
   * @param user the active user
   * @param pretty for pretty JSON
   * @param id the item id
   * @return the response
   */
  protected Response deleteItem(AppUser user, boolean pretty, String id) {
    try {
      DeleteItemRequest request = GeoportalContext.getInstance().getBean(
          "request.DeleteItemRequest",DeleteItemRequest.class);
      request.init(user,pretty);
      request.init(id);
      AppResponse response = request.execute();
      return response.build();
    } catch (Throwable t) {
      return this.writeException(t,pretty);
    }
  }
  
  /**
   * Delete one or more items.
   * @param user the active user
   * @param pretty for pretty JSON
   * @param hsr the http request
   * @param body the request body
   * @return the response
   */
  protected Response deleteItems(AppUser user, boolean pretty, HttpServletRequest hsr, String body) {
    try {
      DeleteItemsRequest request = GeoportalContext.getInstance().getBean(
          "request.DeleteItemsRequest",DeleteItemsRequest.class);
      request.init(user,pretty);
      request.setParameterMap(hsr.getParameterMap());
      request.setBody(body);
      AppResponse response = request.execute();
      return response.build();
    } catch (Throwable t) {
      return this.writeException(t,pretty);
    }
  }
  
  /**
   * Get an item.
   * @param user the active user
   * @param pretty for pretty JSON
   * @param id the item id
   * @param f the response format
   * @param includeMetadata if true then include metadata
   * @return the response
   */
  protected Response getItem(AppUser user, boolean pretty, String id, String f, boolean includeMetadata) {
    try {
      GetItemRequest request = GeoportalContext.getInstance().getBean(
          "request.GetItemRequest",GetItemRequest.class);  
      request.init(user,pretty);
      request.init(id,f,includeMetadata);
      AppResponse response = request.execute();
      return response.build();
    } catch (Throwable t) {
      return this.writeException(t,pretty);
    }
  }
  
  /**
   * Get item metadata.
   * @param user the active user
   * @param id the item id
   * @return the response
   */
  protected Response getMetadata(AppUser user, String id) {
    boolean pretty = false;
    try {
      GetMetadataRequest request = GeoportalContext.getInstance().getBean(
          "request.GetMetadataRequest",GetMetadataRequest.class); 
      request.init(user,pretty);
      request.init(id);
      AppResponse response = request.execute();
      return response.build();
    } catch (Throwable t) {
      return this.writeException(t,pretty);
    }
  }
  
  /**
   * Publish metadata.
   * @param user the active user
   * @param pretty for pretty JSON
   * @param id the item id
   * @param content the content to publish
   * @return the response
   */
  protected Response publishMetadata( AppUser user, boolean pretty, String id, String content) {
    try {
      //System.err.println("publishMetadata............");
      PublishMetadataRequest request = GeoportalContext.getInstance().getBean(
          "request.PublishMetadataRequest",PublishMetadataRequest.class);
      request.init(user,pretty);
      request.init(id,content);
      AppResponse response = request.execute();
      return response.build();
    } catch (Throwable t) {
      return this.writeException(t,pretty);
    }
  }
  
  /**
   * Reset the index for the metadata alias.
   * @param user the active user
   * @param pretty for pretty JSON
   * @param indexName the index to associated with the metadata alias
   * @return the response
   */
  protected Response realias(AppUser user, boolean pretty, String indexName) {
    try {
      RealiasRequest request = GeoportalContext.getInstance().getBeanIfDeclared(
          "request.RealiasRequest",RealiasRequest.class,new RealiasRequest());
      request.init(user,pretty);
      request.setIndexName(indexName);
      AppResponse response = request.execute();
      return response.build();
    } catch (Throwable t) {
      return this.writeException(t,pretty);
    }
  }
  
  /**
   * Re-index.
   * @param user the active user
   * @param pretty for pretty JSON
   * @param fromIndexName the from index name
   * @param toIndexName the to index name
   * @param fromVersionCue a from version cue
   * @return the response
   */
  protected Response reindex(AppUser user, boolean pretty, String fromIndexName, String toIndexName, String fromVersionCue) {
    try {
      ReindexRequest request = GeoportalContext.getInstance().getBeanIfDeclared(
          "request.ReindexRequest",ReindexRequest.class,new ReindexRequest());
      request.init(user,pretty);
      request.setFromIndexName(fromIndexName);
      request.setToIndexName(toIndexName);
      request.setFromVersionCue(fromVersionCue);
      AppResponse response = request.execute();
      return response.build();
    } catch (Throwable t) {
      return this.writeException(t,pretty);
    }
  }
    
  /**
   * Transform metadata.
   * @param user the active user
   * @param pretty for pretty JSON
   * @param id the item id
   * @param xml the metadata
   * @param xslt the xslt to use
   * @return the response
   */
  protected Response transformMetadata(AppUser user, boolean pretty, 
      boolean forItemDetails, String id, String xml, String xslt) {
    try {
      TransformMetadataRequest request = GeoportalContext.getInstance().getBean(
          "request.TransformMetadataRequest",TransformMetadataRequest.class);
      request.init(user,pretty);
      request.setForItemDetails(forItemDetails);
      if (forItemDetails) {
        request.setId(id);
      } else {
        request.setXml(xml);
        request.setXslt(xslt);
      }
      AppResponse response = request.execute();
      return response.build();
    } catch (Throwable t) {
      return this.writeException(t,pretty);
    }
  }
  
  /**
   * Validate metadata.
   * @param user the active user
   * @param pretty for pretty JSON
   * @param xml the metadata
   * @return the response
   */
  protected Response validateMetadata(AppUser user, boolean pretty, String xml) {
    try {
      ValidateMetadataRequest request = GeoportalContext.getInstance().getBean(
          "request.ValidateMetadataRequest",ValidateMetadataRequest.class);
      request.init(user,pretty);
      request.init(xml);
      AppResponse response = request.execute();
      return response.build();
    } catch (Throwable t) {
      return this.writeException(t,pretty);
    }
  }
  
  /**
   * Write a deprecated response.
   * @param message the message
   * @return the response
   */
  protected Response writeDeprecated(String message) {
    return (new AppResponse()).buildDeprecated(message);
  }
  
  /**
   * Write an exception response.
   * @param t the cause
   * @param pretty for pretty JSON
   * @return the response
   */
  protected Response writeException(Throwable t, boolean pretty) {
    return (new AppResponse()).buildException(t,pretty);
  }
  
    @GET
	@Path("/allCollections")
	@Produces(MediaType.APPLICATION_JSON)
	@Operation(operationId = "listAllCollections",
	    summary = "Returns the list of all collections.",
	    description = "Includes non STAC collections.")
	//This returns all collections including non STAC collections, used by SetCollections.js to get all collections
	public Response getAllCollections(@Context HttpServletRequest hsr, 
	    @Parameter(description = "The number of collections to return (1 - 10000, default 10000)",
	        schema = @Schema(minimum = "0", maximum = "10000"))
	    @QueryParam("limit") int limit) {
		String responseJSON;
		String finalresponse = "";
		Status status = Response.Status.OK;		
		JSONArray detailErrArray = new JSONArray();
		
		 // 616 return up to 10,000 collections, not full pagination yet
		// if no limit provided (primitive int defaults to 0), set it to 10,000 (max limit for collections)
		if(limit == 0) {
			limit = 10000;
		}		
		if (limit < 0 || limit > 10000) {
			throw new InvalidParameterException("limit", "limit can only be between 1 and 10000");
		}
	
		try {
			// STAC will have collection for each Geoportal collection
			responseJSON = StacHelper.readResourceFile("service/config/stac-collections.json", hsr);

			JSONObject stacCollections = (JSONObject) JSONValue.parse(responseJSON);
			// Get list of collections
			JSONArray collectionsArray = StacHelper.getCollectionList(limit,true);

			stacCollections.put("collections", collectionsArray);
			// respond in STAC JSON
			finalresponse = stacCollections.toString();		

			finalresponse = finalresponse.replaceAll("\\{url\\}", StacHelper.getBaseUrl(hsr));			
	
		} catch (Exception e) {
			LOGGER.error("Error in collections " + e);
			status = Response.Status.INTERNAL_SERVER_ERROR;
			detailErrArray.add(e.getMessage());
			finalresponse = StacHelper.generateResponse("500", "STAC API collection response could not be generated.",detailErrArray);
		}
		return Response.status(status).entity(finalresponse).build();
	}

}