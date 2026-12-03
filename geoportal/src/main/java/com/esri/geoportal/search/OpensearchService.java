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
package com.esri.geoportal.search;
import java.util.HashSet;
import java.util.Set;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.ws.rs.ApplicationPath;
import jakarta.ws.rs.Consumes;
import jakarta.ws.rs.GET;
import jakarta.ws.rs.POST;
import jakarta.ws.rs.Path;
import jakarta.ws.rs.container.AsyncResponse;
import jakarta.ws.rs.container.Suspended;
import jakarta.ws.rs.core.Application;
import jakarta.ws.rs.core.Context;
import jakarta.ws.rs.core.MediaType;
import jakarta.ws.rs.core.MultivaluedMap;
import jakarta.ws.rs.core.SecurityContext;

import com.esri.geoportal.context.AppUser;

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

/**
 * Opensearch service provider.
 */
@Tag(name = "OPENSEARCH")
@ApplicationPath("opensearch")
@Path("")
public class OpensearchService extends Application {

  @Override
  public Set<Class<?>> getClasses() {
    Set<Class<?>> resources = new HashSet<Class<?>>();
    resources.add(OpensearchService.class);
    return resources;
  }

  @GET
  @Operation(operationId = "opensearch",
      summary = "Search the catalog (OpenSearch).",
      description = "Query parameter support depends on the type of target. "
          + "Examples: opensearch?q=map, opensearch?f=json&pretty=true&q=roads&target={\"type\":\"portal\",\"url\":\"https://www.arcgis.com\"}",
      parameters = {
        @Parameter(name = "f", in = ParameterIn.QUERY, description = "The response format",
            schema = @Schema(allowableValues = {"atom","json","csw","rss","csv","kml","eros","json-source"}, defaultValue = "atom")),
        @Parameter(name = "q", in = ParameterIn.QUERY, description = "The search terms"),
        @Parameter(name = "start", in = ParameterIn.QUERY, description = "The starting index (1 is the first)", schema = @Schema(type = "integer", minimum = "1")),
        @Parameter(name = "num", in = ParameterIn.QUERY, description = "The number of items to return", schema = @Schema(type = "integer", minimum = "0")),
        @Parameter(name = "bbox", in = ParameterIn.QUERY, description = "The bounding envelope WGS84 (bbox=xmin,ymin,xmax,ymax)"),
        @Parameter(name = "spatialRel", in = ParameterIn.QUERY, description = "Applies to a bbox filter (Elasticsearch target)", schema = @Schema(allowableValues = {"intersects","within"})),
        @Parameter(name = "time", in = ParameterIn.QUERY, description = "The time period for the resource (time=start/end) (ISO 8601)"),
        @Parameter(name = "modified", in = ParameterIn.QUERY, description = "The modified date for the item (modified=start/end) (ISO 8601)"),
        @Parameter(name = "id", in = ParameterIn.QUERY, description = "An item id (multiples allowed: id=&id=&id=)", array = @ArraySchema(schema = @Schema(type = "string"))),
        @Parameter(name = "type", in = ParameterIn.QUERY, description = "An item type (multiples allowed: type=&type=&type=)", array = @ArraySchema(schema = @Schema(type = "string"))),
        @Parameter(name = "filter", in = ParameterIn.QUERY, description = "A secondary filter (search terms)"),
        @Parameter(name = "sort", in = ParameterIn.QUERY, description = "The sort option (e.g. sort=title:asc&sort=modified:desc)", array = @ArraySchema(schema = @Schema(type = "string"))),
        @Parameter(name = "target", in = ParameterIn.QUERY, description = "The target catalog, a JSON structure (object or array) with the properties: url, type (geoportal|portal|csw2|csw3) and profile (e.g. CSW2_Geoportal1)"),
        @Parameter(name = "orgid", in = ParameterIn.QUERY, description = "An organization id (ArcGIS target, multiples allowed)", array = @ArraySchema(schema = @Schema(type = "string"))),
        @Parameter(name = "group", in = ParameterIn.QUERY, description = "A group id (ArcGIS target, multiples allowed)", array = @ArraySchema(schema = @Schema(type = "string"))),
        @Parameter(name = "pretty", in = ParameterIn.QUERY, description = "For an indented response", schema = @Schema(type = "boolean"))
      })
  public void get(@Suspended final AsyncResponse asyncResponse,
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr) {
    AppUser user = new AppUser(hsr,sc);
    new SearchRequest(asyncResponse,user).execute(hsr);
  }
  
  @POST
  @Consumes({MediaType.APPLICATION_FORM_URLENCODED})
  @Operation(operationId = "opensearchPost",
      summary = "Search the catalog (OpenSearch POST).",
      description = "Search parameters can be supplied as form parameters (see GET /opensearch), "
          + "or (Elasticsearch target) an Elasticsearch Query DSL can be supplied as a JSON body.")
  public void post(@Suspended final AsyncResponse asyncResponse,
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      MultivaluedMap<String, String> requestParams) {
    AppUser user = new AppUser(hsr,sc);
    new SearchRequest(asyncResponse,user).execute(hsr);
  }
  
  @POST
  @Consumes({MediaType.APPLICATION_JSON,MediaType.TEXT_PLAIN,MediaType.WILDCARD})
  @Operation(requestBody = @RequestBody(description = "Elasticsearch Query DSL (Elasticsearch target)",
      content = @Content(mediaType = MediaType.APPLICATION_JSON, schema = @Schema(ref = "ElasticQuery"),
          examples = @ExampleObject(value = "{\"query\":{\"term\":{\"sys_owner_s\":\"me\"}},\"aggregations\":{\"myKey\":{\"terms\":{\"field\":\"keywords_s\"}}}}"))))
  public void postString(@Suspended final AsyncResponse asyncResponse,
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      String body) {
    AppUser user = new AppUser(hsr,sc);
    new SearchRequest(asyncResponse,user).execute(hsr,body);
  }
  
  @GET
  @Path("/description")
  @Operation(operationId = "opensearchDescription",
      summary = "The OpenSearch description document.",
      responses = @ApiResponse(responseCode = "200", description = "The OpenSearch description",
          content = @Content(mediaType = "application/opensearchdescription+xml")))
  public void getDescription(@Suspended final AsyncResponse asyncResponse,
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr) {
    AppUser user = new AppUser(hsr,sc);
    new SearchRequest(asyncResponse,user).execute(hsr);
  }
  
  @POST
  @Path("/description")
  @Operation(operationId = "opensearchDescriptionPost",
      summary = "The OpenSearch description document (POST).",
      responses = @ApiResponse(responseCode = "200", description = "The OpenSearch description",
          content = @Content(mediaType = "application/opensearchdescription+xml")))
  public void postDescription(@Suspended final AsyncResponse asyncResponse, 
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr) {
    AppUser user = new AppUser(hsr,sc);
    new SearchRequest(asyncResponse,user).execute(hsr);
  }

}