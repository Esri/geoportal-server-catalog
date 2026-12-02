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
package com.esri.geoportal.service.openapi;

import java.util.HashSet;
import java.util.Set;

import org.apache.commons.text.StringEscapeUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import com.esri.geoportal.context.AppResponse;
import com.esri.geoportal.context.GeoportalContext;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;

import io.swagger.v3.oas.annotations.Hidden;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.ws.rs.ApplicationPath;
import jakarta.ws.rs.GET;
import jakarta.ws.rs.Path;
import jakarta.ws.rs.QueryParam;
import jakarta.ws.rs.core.Application;
import jakarta.ws.rs.core.Context;
import jakarta.ws.rs.core.MediaType;
import jakarta.ws.rs.core.Response;

/**
 * Serves the OpenAPI 3 document generated from the REST service documentation.
 * <p>
 *   http://host:port/geoportal/openapi/openapi.json
 * </p>
 * <p>
 *   The document is generated once (lazily) and cached. Use <code>?refresh=true</code>
 *   to force regeneration and <code>?pretty=true</code> for an indented response.
 * </p>
 */
@Hidden
@ApplicationPath("openapi")
@Path("")
public class OpenApiService extends Application {

  private static final Logger LOGGER = LoggerFactory.getLogger(OpenApiService.class);
  private static final ObjectMapper MAPPER = new ObjectMapper();
  private static volatile ObjectNode DOCUMENT;

  @Override
  public Set<Class<?>> getClasses() {
    Set<Class<?>> resources = new HashSet<Class<?>>();
    resources.add(OpenApiService.class);
    return resources;
  }

  @GET
  public Response getDefault(@Context HttpServletRequest hsr,
      @QueryParam("pretty") boolean pretty,
      @QueryParam("refresh") boolean refresh) {
    return getDocument(hsr,pretty,refresh);
  }

  @GET
  @Path("openapi.json")
  public Response getJson(@Context HttpServletRequest hsr,
      @QueryParam("pretty") boolean pretty,
      @QueryParam("refresh") boolean refresh) {
    return getDocument(hsr,pretty,refresh);
  }

  /**
   * Build the response.
   * @param hsr the request
   * @param pretty for an indented response
   * @param refresh to regenerate the document
   * @return the response
   */
  protected Response getDocument(HttpServletRequest hsr, boolean pretty, boolean refresh) {
    try {
      if (refresh && !hsr.isUserInRole("ADMIN")) {
        return Response.status(Response.Status.FORBIDDEN).build();
      }
      ObjectNode doc = getOrGenerate(refresh);
      String json = pretty
          ? MAPPER.writerWithDefaultPrettyPrinter().writeValueAsString(doc)
          : MAPPER.writeValueAsString(doc);
      String contextPath = hsr.getContextPath();
      if (contextPath == null || contextPath.equals("/")) contextPath = "";
      String serverUrl = contextPath.isEmpty() ? "/" : contextPath;
      json = json.replace(OpenApiGenerator.PLACEHOLDER_CONTEXT_PATH,StringEscapeUtils.escapeJson(contextPath));
      json = json.replace(OpenApiGenerator.PLACEHOLDER_SERVER_URL,StringEscapeUtils.escapeJson(serverUrl));
      return Response.ok(json).type(MediaType.APPLICATION_JSON_TYPE.withCharset("UTF-8")).build();
    } catch (Exception ex) {
      LOGGER.error("OpenAPI document generation failed",ex);
      return (new AppResponse()).buildException(ex,pretty);
    }
  }

  private static ObjectNode getOrGenerate(boolean refresh) throws Exception {
    ObjectNode doc = DOCUMENT;
    if (doc == null || refresh) {
      synchronized (OpenApiService.class) {
        doc = DOCUMENT;
        if (doc == null || refresh) {
          doc = new OpenApiGenerator().generate();
          try {
            String version = GeoportalContext.getInstance().getVersion();
            if (version != null && !version.isEmpty() && doc.has("info")) {
              ((ObjectNode)doc.get("info")).put("version",version);
            }
          } catch (Throwable t) {
            LOGGER.debug("OpenAPI: unable to read geoportal version: "+t);
          }
          DOCUMENT = doc;
        }
      }
    }
    return doc;
  }

}
