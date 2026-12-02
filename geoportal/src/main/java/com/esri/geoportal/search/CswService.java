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
import io.swagger.v3.oas.annotations.media.Content;
import io.swagger.v3.oas.annotations.media.ExampleObject;
import io.swagger.v3.oas.annotations.media.Schema;
import io.swagger.v3.oas.annotations.parameters.RequestBody;
import io.swagger.v3.oas.annotations.responses.ApiResponse;
import io.swagger.v3.oas.annotations.tags.Tag;

/**
 * CSW service provider.
 */
@Tag(name = "CSW")
@ApplicationPath("csw")
@Path("")
public class CswService extends Application {

  /* OpenAPI documentation constants */
  static final String DOC_GETRECORDS_EXAMPLE = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
      + "<csw:GetRecords xmlns:csw=\"http://www.opengis.net/cat/csw/2.0.2\" xmlns:ogc=\"http://www.opengis.net/ogc\"\n"
      + "  xmlns:gml=\"http://www.opengis.net/gml\" service=\"CSW\" version=\"2.0.2\" resultType=\"results\" startPosition=\"1\" maxRecords=\"10\">\n"
      + "  <csw:Query typeNames=\"csw:Record\">\n"
      + "    <csw:ElementSetName>summary</csw:ElementSetName>\n"
      + "    <csw:Constraint version=\"1.1.0\">\n"
      + "      <ogc:Filter>\n"
      + "        <ogc:PropertyIsLike wildCard=\"*\" escape=\"\\\" singleChar=\"?\">\n"
      + "          <ogc:PropertyName>AnyText</ogc:PropertyName>\n"
      + "          <ogc:Literal>data</ogc:Literal>\n"
      + "        </ogc:PropertyIsLike>\n"
      + "      </ogc:Filter>\n"
      + "    </csw:Constraint>\n"
      + "  </csw:Query>\n"
      + "</csw:GetRecords>";

  @Override
  public Set<Class<?>> getClasses() {
    Set<Class<?>> resources = new HashSet<Class<?>>();
    resources.add(CswService.class);
    return resources;
  }

  @GET
  @Operation(operationId = "cswGet",
      summary = "CSW request (KVP).",
      description = "Supports GetCapabilities, DescribeRecord, GetRecords and GetRecordById. "
          + "Examples: csw?service=CSW&request=GetCapabilities&version=3.0.0, "
          + "csw?service=CSW&request=GetRecords&q=*:*, csw?service=CSW&request=GetRecordById&id={id}. "
          + "GetRecords also supports the OpenSearch parameters (q, bbox, time, start, num ...).",
      parameters = {
        @Parameter(name = "service", in = ParameterIn.QUERY, description = "The OGC service type",
            schema = @Schema(allowableValues = {"CSW"}, defaultValue = "CSW")),
        @Parameter(name = "request", in = ParameterIn.QUERY, description = "The CSW request",
            schema = @Schema(allowableValues = {"GetCapabilities","DescribeRecord","GetRecords","GetRecordById"}, defaultValue = "GetCapabilities")),
        @Parameter(name = "version", in = ParameterIn.QUERY, description = "The CSW version",
            schema = @Schema(allowableValues = {"2.0.2","3.0.0"})),
        @Parameter(name = "id", in = ParameterIn.QUERY, description = "The record id (GetRecordById)"),
        @Parameter(name = "elementSetName", in = ParameterIn.QUERY, description = "The element set (GetRecords, GetRecordById)",
            schema = @Schema(allowableValues = {"brief","summary","full"})),
        @Parameter(name = "outputSchema", in = ParameterIn.QUERY, description = "The output schema (e.g. http://www.isotc211.org/2005/gmd)"),
        @Parameter(name = "q", in = ParameterIn.QUERY, description = "The search terms (GetRecords)"),
        @Parameter(name = "bbox", in = ParameterIn.QUERY, description = "The bounding envelope WGS84 (bbox=xmin,ymin,xmax,ymax) (GetRecords)"),
        @Parameter(name = "startPosition", in = ParameterIn.QUERY, description = "The starting record (GetRecords)", schema = @Schema(type = "integer")),
        @Parameter(name = "maxRecords", in = ParameterIn.QUERY, description = "The number of records to return (GetRecords)", schema = @Schema(type = "integer"))
      },
      responses = @ApiResponse(responseCode = "200", description = "The CSW response",
          content = @Content(mediaType = MediaType.APPLICATION_XML)))
  public void get(@Suspended final AsyncResponse asyncResponse, 
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr) {
    AppUser user = new AppUser(hsr,sc);
    new SearchRequest(asyncResponse,user).execute(hsr);
  }
  
  @POST
  @Consumes({MediaType.APPLICATION_FORM_URLENCODED})
  @Operation(operationId = "cswPost",
      summary = "CSW request (POST).",
      description = "Post a CSW XML request (e.g. csw:GetRecords, csw:GetRecordById, csw:GetCapabilities) "
          + "or form encoded KVP parameters (see GET /csw).",
      responses = @ApiResponse(responseCode = "200", description = "The CSW response",
          content = @Content(mediaType = MediaType.APPLICATION_XML)))
  public void post(@Suspended final AsyncResponse asyncResponse,
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      MultivaluedMap<String, String> requestParams) {
    AppUser user = new AppUser(hsr,sc);
    new SearchRequest(asyncResponse,user).execute(hsr,requestParams);
  }
 
  @POST
  @Consumes({MediaType.APPLICATION_XML,MediaType.TEXT_XML,MediaType.TEXT_PLAIN,MediaType.WILDCARD})
  @Operation(requestBody = @RequestBody(description = "A CSW XML request",
      content = {
        @Content(mediaType = MediaType.APPLICATION_XML, schema = @Schema(type = "string"),
            examples = @ExampleObject(name = "GetRecords", value = DOC_GETRECORDS_EXAMPLE)),
        @Content(mediaType = MediaType.TEXT_XML, schema = @Schema(type = "string"),
            examples = @ExampleObject(name = "GetRecords", value = DOC_GETRECORDS_EXAMPLE))
      }))
  public void postString(@Suspended final AsyncResponse asyncResponse,
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      String body) {
    AppUser user = new AppUser(hsr,sc);
    new SearchRequest(asyncResponse,user).execute(hsr,body);
  }

}
