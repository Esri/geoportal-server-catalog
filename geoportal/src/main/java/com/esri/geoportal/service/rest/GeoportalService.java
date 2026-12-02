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

import com.esri.geoportal.base.security.ArcgisAuthService;
import com.esri.geoportal.base.security.Group;
import com.esri.geoportal.context.AppRequest;
import com.esri.geoportal.context.AppResponse;
import com.esri.geoportal.context.AppUser;
import com.esri.geoportal.context.GeoportalContext;

import java.util.List;

import jakarta.json.Json;
import jakarta.json.JsonArrayBuilder;
import jakarta.json.JsonObjectBuilder;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.ws.rs.GET;
import jakarta.ws.rs.Path;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.Parameter;
import io.swagger.v3.oas.annotations.media.Content;
import io.swagger.v3.oas.annotations.responses.ApiResponse;
import io.swagger.v3.oas.annotations.tags.Tag;
import jakarta.ws.rs.QueryParam;
import jakarta.ws.rs.core.Context;
import jakarta.ws.rs.core.MediaType;
import jakarta.ws.rs.core.Response;
import jakarta.ws.rs.core.SecurityContext;

/**
 * Handles /rest/geoportal requests.
 */
@Tag(name = "REST")
@Path("/geoportal")
public class GeoportalService {

  @GET
  @Operation(operationId = "getSelf",
      summary = "Provides information on the Geoportal application itself.",
      description = "Returns the version, index name, supported capabilities and the active user (username, roles and groups).",
      responses = @ApiResponse(responseCode = "200", description = "Successful operation",
          content = @Content(mediaType = MediaType.APPLICATION_JSON)))
  public Response getSelf(
      @Context SecurityContext sc,
      @Context HttpServletRequest hsr,
      @Parameter(description = "An optional access token (a bearer token in the Authorization header is preferred)")
      @QueryParam("access_token") String jwtToken,
      @Parameter(description = "For an indented response") @QueryParam("pretty") boolean pretty) {
    AppUser user = new AppUser(hsr,sc);
    return self(user,pretty);
  }
  
  /**
   * Provide information on the Geoportal application itself.
   * @param user the active user
   * @param pretty for pretty JSON
   * @return the response
   */
  protected Response self(AppUser user, boolean pretty) {    
    try {
      GeoportalContext gc = GeoportalContext.getInstance();
      AppResponse response = new AppResponse();
      AppRequest request = new AppRequest() {
        @Override
        public AppResponse execute() throws Exception {
          return null;
        }
      };
      request.init(user,pretty);
      JsonObjectBuilder jso = Json.createObjectBuilder();
      
      jso.add("version",gc.getVersion());
      jso.add("metadataIndexName",gc.getElasticContext().getItemIndexName());
      jso.add("supportsApprovalStatus",gc.getSupportsApprovalStatus());
      jso.add("supportsGroupBasedAccess",gc.getSupportsGroupBasedAccess());
      jso.add("supportsCollections",gc.getSupportsCollections());
      
      if (user != null && user.getUsername() != null) {
        JsonObjectBuilder jsoUser = Json.createObjectBuilder()
          .add("username",user.getUsername())
          .add("isAdmin",user.isAdmin())
          .add("isPublisher",user.isPublisher())
          .add("isAnonymous",user.isAnonymous());
        if (gc.getSupportsGroupBasedAccess()) {
          JsonArrayBuilder jsaGroups = Json.createArrayBuilder();
          List<Group> groups = user.getGroups();
          if (groups != null) {
            for (Group group: groups) {
              jsaGroups.add(Json.createObjectBuilder()
                .add("id",group.id)
                .add("name",group.name)
              );
            }         
          }
          jsoUser.add("groups",jsaGroups);
        }
        jso.add("user",jsoUser);
      }
      
      ArcgisAuthService ap = gc.getBeanIfDeclared("arcgisAuthService",
    		  ArcgisAuthService.class,null);
      if (ap != null && ap.isArgisAuthEnabled()) {
        jso.add("arcgisOAuth",Json.createObjectBuilder()
          .add("appId",ap.getAppId())
          .add("portalUrl",ap.getPortalUrl())
          .add("restUrl",ap.getRestUrl())
          .add("expirationMinutes",ap.getExpirationMinutes())
          .add("showMyProfileLink",ap.getShowMyProfileLink())
        );
        if (ap.getCreateAccountUrl() != null && ap.getCreateAccountUrl().length() > 0) {
          jso.add("createAccountUrl",ap.getCreateAccountUrl());
        }
      }
      
      response.writeOkJson(request,jso);
      return response.build();      
    } catch (Throwable t) {
      return this.writeException(t,pretty);
    }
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
  
}