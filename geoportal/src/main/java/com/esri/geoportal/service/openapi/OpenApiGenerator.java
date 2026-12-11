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

import java.io.IOException;
import java.io.InputStream;
import java.lang.annotation.Annotation;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.lang.reflect.ParameterizedType;
import java.lang.reflect.Type;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.Comparator;
import java.util.Date;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.TreeSet;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.config.BeanDefinition;
import org.springframework.context.annotation.ClassPathScanningCandidateComponentProvider;
import org.springframework.core.MethodParameter;
import org.springframework.core.annotation.AnnotatedElementUtils;
import org.springframework.core.annotation.SynthesizingMethodParameter;
import org.springframework.core.io.DefaultResourceLoader;
import org.springframework.core.type.filter.AnnotationTypeFilter;
import org.springframework.stereotype.Controller;
import org.springframework.web.bind.annotation.CookieValue;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestMethod;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ValueConstants;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;

import io.swagger.v3.oas.annotations.Hidden;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.enums.Explode;
import io.swagger.v3.oas.annotations.enums.ParameterIn;
import io.swagger.v3.oas.annotations.headers.Header;
import io.swagger.v3.oas.annotations.media.ArraySchema;
import io.swagger.v3.oas.annotations.media.Content;
import io.swagger.v3.oas.annotations.media.ExampleObject;
import io.swagger.v3.oas.annotations.media.Schema;
import io.swagger.v3.oas.annotations.responses.ApiResponse;
import io.swagger.v3.oas.annotations.security.SecurityRequirement;
import io.swagger.v3.oas.annotations.tags.Tag;

import jakarta.ws.rs.ApplicationPath;
import jakarta.ws.rs.BeanParam;
import jakarta.ws.rs.Consumes;
import jakarta.ws.rs.CookieParam;
import jakarta.ws.rs.DefaultValue;
import jakarta.ws.rs.FormParam;
import jakarta.ws.rs.HeaderParam;
import jakarta.ws.rs.HttpMethod;
import jakarta.ws.rs.MatrixParam;
import jakarta.ws.rs.Path;
import jakarta.ws.rs.PathParam;
import jakarta.ws.rs.Produces;
import jakarta.ws.rs.QueryParam;
import jakarta.ws.rs.container.Suspended;
import jakarta.ws.rs.core.Application;
import jakarta.ws.rs.core.Context;
import jakarta.ws.rs.core.MultivaluedMap;

/**
 * Generates an OpenAPI 3 document from the REST service documentation.
 * <p>
 * The REST services (JAX-RS resources registered through an
 * {@link ApplicationPath} annotated {@link Application}, and Spring MVC
 * controllers) are discovered on the classpath. Paths, HTTP methods,
 * parameters, request bodies and media types are derived from the
 * JAX-RS / Spring mapping annotations, and are enriched with the
 * documentation supplied through the standard OpenAPI annotations
 * ({@link Operation}, {@link io.swagger.v3.oas.annotations.Parameter},
 * {@link Tag}, {@link ApiResponse}, ...) placed on the services.
 * </p>
 * <p>
 * Static content (info, security schemes, shared schemas and endpoints that
 * are not implemented by a REST service, e.g. the OAuth2 token endpoint) is
 * read from <code>classpath:openapi/openapi-base.json</code>.
 * </p>
 */
public class OpenApiGenerator {

  private static final Logger LOGGER = LoggerFactory.getLogger(OpenApiGenerator.class);

  /** The base document resource. */
  public static final String BASE_RESOURCE = "openapi/openapi-base.json";

  /** The package scanned for REST services. */
  public static final String BASE_PACKAGE = "com.esri.geoportal";

  /** Placeholder for the web application context path (e.g. /geoportal). */
  public static final String PLACEHOLDER_CONTEXT_PATH = "${contextPath}";

  /** Placeholder for the server url (the context path, or / for the root context). */
  public static final String PLACEHOLDER_SERVER_URL = "${serverUrl}";

  private static final String DEFAULT_BODY_MEDIA_TYPE = "application/json";
  private static final String FORM_MEDIA_TYPE = "application/x-www-form-urlencoded";
  private static final String WILDCARD_MEDIA_TYPE = "*/*";
  private static final List<String> HTTP_METHOD_ORDER = Arrays.asList(
      "get","put","post","delete","options","head","patch","trace");
  private static final Pattern PATH_TEMPLATE_REGEX = Pattern.compile("\\{\\s*([^}:\\s]+)\\s*:[^}]*\\}");
  private static final Pattern PATH_TEMPLATE = Pattern.compile("\\{([^}]+)\\}");

  private final ObjectMapper mapper = new ObjectMapper();
  private final JsonNodeFactory nf = JsonNodeFactory.instance;

  private final Map<String,ObjectNode> paths = new TreeMap<>();
  private final Map<String,ObjectNode> tags = new LinkedHashMap<>();
  private final Set<String> operationIds = new HashSet<>();

  /** A discovered REST resource. */
  protected static class ResourceClass {
    final String prefix;
    final Class<?> type;
    final boolean spring;
    ResourceClass(String prefix, Class<?> type, boolean spring) {
      this.prefix = prefix;
      this.type = type;
      this.spring = spring;
    }
  }

  /** Collected information for a single operation. */
  protected static class OperationInfo {
    String path;
    String httpMethod;
    List<String> consumes = new ArrayList<>();
    List<String> produces = new ArrayList<>();
    List<ObjectNode> parameters = new ArrayList<>();
    Map<String,ObjectNode> formFields = new LinkedHashMap<>();
    Class<?> bodyType;
    Type bodyGenericType;
    boolean bodyRequired;
    List<io.swagger.v3.oas.annotations.parameters.RequestBody> bodyDocs = new ArrayList<>();
  }

  /* ======================================================================= */

  /**
   * Generate the OpenAPI document.
   * @return the document (containing context path placeholders)
   * @throws IOException if the base document cannot be read
   */
  public ObjectNode generate() throws IOException {
    ObjectNode doc = loadBase();

    // tags declared within the base document come first
    JsonNode baseTags = doc.get("tags");
    if (baseTags != null && baseTags.isArray()) {
      for (JsonNode t: baseTags) {
        if (t.hasNonNull("name")) {
          tags.put(t.get("name").asText(),(ObjectNode)t.deepCopy());
        }
      }
    }

    // paths declared within the base document (endpoints that are not REST services)
    JsonNode basePaths = doc.get("paths");
    if (basePaths != null && basePaths.isObject()) {
      Iterator<Map.Entry<String,JsonNode>> it = basePaths.fields();
      while (it.hasNext()) {
        Map.Entry<String,JsonNode> e = it.next();
        if (e.getValue().isObject()) {
          paths.put(e.getKey(),(ObjectNode)e.getValue().deepCopy());
          e.getValue().fields().forEachRemaining(op -> {
            if (op.getValue().hasNonNull("operationId")) {
              operationIds.add(op.getValue().get("operationId").asText());
            }
          });
        }
      }
    }

    for (ResourceClass rc: discoverResources()) {
      try {
        readClass(rc);
      } catch (Throwable t) {
        LOGGER.warn("OpenAPI: unable to document "+rc.type.getName()+": "+t);
      }
    }

    applyAnonymousAccess();

    // write tags
    ArrayNode tagArray = nf.arrayNode();
    tags.values().forEach(tagArray::add);
    doc.set("tags",tagArray);

    // write paths (sorted by path, operations ordered by http method)
    ObjectNode pathsNode = nf.objectNode();
    for (Map.Entry<String,ObjectNode> e: paths.entrySet()) {
      ObjectNode ordered = nf.objectNode();
      ObjectNode item = e.getValue();
      List<String> keys = new ArrayList<>();
      item.fieldNames().forEachRemaining(keys::add);
      keys.sort(Comparator.comparingInt(k -> {
        int i = HTTP_METHOD_ORDER.indexOf(k);
        return (i < 0) ? -1 : i; // non operation fields (summary, parameters ...) first
      }));
      for (String k: keys) ordered.set(k,item.get(k));
      pathsNode.set(e.getKey(),ordered);
    }
    doc.set("paths",pathsNode);
    return doc;
  }

  /**
   * Load the base document.
   * @return the base document
   * @throws IOException if an exception occurs
   */
  protected ObjectNode loadBase() throws IOException {
    ClassLoader cl = OpenApiGenerator.class.getClassLoader();
    try (InputStream is = cl.getResourceAsStream(BASE_RESOURCE)) {
      if (is != null) {
        JsonNode node = mapper.readTree(is);
        if (node != null && node.isObject()) {
          return (ObjectNode)node;
        }
      } else {
        LOGGER.warn("OpenAPI: base resource not found: "+BASE_RESOURCE);
      }
    }
    ObjectNode doc = nf.objectNode();
    doc.put("openapi","3.0.3");
    doc.putObject("info").put("title","Geoportal Server API").put("version","");
    return doc;
  }

  /* ======================================================================= */

  /**
   * Discover the REST services.
   * @return the resources
   */
  protected List<ResourceClass> discoverResources() {
    List<ResourceClass> list = new ArrayList<>();
    ClassLoader cl = OpenApiGenerator.class.getClassLoader();
    ClassPathScanningCandidateComponentProvider scanner = new ClassPathScanningCandidateComponentProvider(false);
    scanner.setResourceLoader(new DefaultResourceLoader(cl));
    scanner.addIncludeFilter(new AnnotationTypeFilter(ApplicationPath.class));
    scanner.addIncludeFilter(new AnnotationTypeFilter(Controller.class));
    Set<String> names = new TreeSet<>();
    for (BeanDefinition bd: scanner.findCandidateComponents(BASE_PACKAGE)) {
      if (bd.getBeanClassName() != null) names.add(bd.getBeanClassName());
    }
    Set<Class<?>> seen = new HashSet<>();
    for (String name: names) {
      try {
        Class<?> cls = Class.forName(name,false,cl);
        if (isHidden(cls)) continue;
        ApplicationPath ap = cls.getAnnotation(ApplicationPath.class);
        if (ap != null) {
          String prefix = ap.value();
          if (cls.isAnnotationPresent(Path.class)) {
            if (seen.add(cls)) list.add(new ResourceClass(prefix,cls,false));
          } else if (Application.class.isAssignableFrom(cls) && !Modifier.isAbstract(cls.getModifiers())) {
            Application app = (Application)cls.getDeclaredConstructor().newInstance();
            Set<Class<?>> classes = app.getClasses();
            if (classes != null) {
              List<Class<?>> sorted = new ArrayList<>(classes);
              sorted.sort(Comparator.comparing(Class::getName));
              for (Class<?> r: sorted) {
                if (r.isAnnotationPresent(Path.class) && !isHidden(r) && seen.add(r)) {
                  list.add(new ResourceClass(prefix,r,false));
                }
              }
            }
          }
        } else if (AnnotatedElementUtils.hasAnnotation(cls,Controller.class)) {
          if (seen.add(cls)) list.add(new ResourceClass("",cls,true));
        }
      } catch (Throwable t) {
        LOGGER.warn("OpenAPI: unable to inspect "+name+": "+t);
      }
    }
    return list;
  }

  /* ======================================================================= */

  /**
   * Read a resource class.
   * @param rc the resource
   */
  protected void readClass(ResourceClass rc) {
    Class<?> cls = rc.type;
    List<String> classTags = readClassTags(rc);
    List<Method> methods = new ArrayList<>(Arrays.asList(cls.getMethods()));
    methods.sort(Comparator.comparing(Method::getName).thenComparingInt(Method::getParameterCount)
        .thenComparing(m -> Arrays.toString(m.getParameterTypes())));
    for (Method m: methods) {
      if (m.isBridge() || m.isSynthetic() || isHidden(m)) continue;
      Operation op = m.getAnnotation(Operation.class);
      if (op != null && op.hidden()) continue;
      List<OperationInfo> infos = rc.spring ? readSpringMethod(rc,m) : readJaxRsMethod(rc,m);
      for (OperationInfo info: infos) {
        addOperation(rc,m,op,info,classTags);
      }
    }
  }

  /**
   * Read the tags for a class (adds them to the document tags).
   * @param rc the resource
   * @return the tag names
   */
  protected List<String> readClassTags(ResourceClass rc) {
    List<String> names = new ArrayList<>();
    for (Tag tag: rc.type.getAnnotationsByType(Tag.class)) {
      if (tag.name().isEmpty()) continue;
      names.add(tag.name());
      ObjectNode t = tags.get(tag.name());
      if (t == null) {
        t = nf.objectNode().put("name",tag.name());
        tags.put(tag.name(),t);
      }
      if (!tag.description().isEmpty() && !t.hasNonNull("description")) {
        t.put("description",tag.description());
      }
      if (!tag.externalDocs().url().isEmpty() && !t.has("externalDocs")) {
        ObjectNode ed = t.putObject("externalDocs").put("url",tag.externalDocs().url());
        if (!tag.externalDocs().description().isEmpty()) ed.put("description",tag.externalDocs().description());
      }
    }
    if (names.isEmpty()) {
      String n = (rc.prefix != null && !rc.prefix.replace("/","").isEmpty())
          ? rc.prefix.replace("/","").toUpperCase() : rc.type.getSimpleName();
      names.add(n);
    }
    return names;
  }

  /* ======================================================================= */

  /**
   * Read a JAX-RS resource method.
   * @param rc the resource
   * @param m the method
   * @return the operations
   */
  protected List<OperationInfo> readJaxRsMethod(ResourceClass rc, Method m) {
    List<OperationInfo> list = new ArrayList<>();
    String httpMethod = null;
    for (Annotation a: m.getAnnotations()) {
      HttpMethod hm = a.annotationType().getAnnotation(HttpMethod.class);
      if (hm != null) {
        httpMethod = hm.value();
        break;
      }
    }
    if (httpMethod == null) return list;

    Path classPath = rc.type.getAnnotation(Path.class);
    Path methodPath = m.getAnnotation(Path.class);
    OperationInfo info = new OperationInfo();
    info.httpMethod = httpMethod.toLowerCase();
    info.path = joinPath(rc.prefix,classPath != null ? classPath.value() : null,
        methodPath != null ? methodPath.value() : null);

    Consumes consumes = m.getAnnotation(Consumes.class);
    if (consumes == null) consumes = rc.type.getAnnotation(Consumes.class);
    if (consumes != null) info.consumes.addAll(splitMediaTypes(consumes.value()));
    Produces produces = m.getAnnotation(Produces.class);
    if (produces == null) produces = rc.type.getAnnotation(Produces.class);
    if (produces != null) info.produces.addAll(splitMediaTypes(produces.value()));

    java.lang.reflect.Parameter[] params = m.getParameters();
    for (int i=0; i<params.length; i++) {
      java.lang.reflect.Parameter p = params[i];
      if (p.isAnnotationPresent(Context.class) || p.isAnnotationPresent(Suspended.class)
          || p.isAnnotationPresent(BeanParam.class) || p.isAnnotationPresent(MatrixParam.class)) {
        continue;
      }
      io.swagger.v3.oas.annotations.Parameter doc = p.getAnnotation(io.swagger.v3.oas.annotations.Parameter.class);
      if (doc != null && doc.hidden()) continue;
      DefaultValue dv = p.getAnnotation(DefaultValue.class);
      String defaultValue = (dv != null) ? dv.value() : null;
      String name = null, in = null;
      if (p.isAnnotationPresent(QueryParam.class)) {
        name = p.getAnnotation(QueryParam.class).value(); in = "query";
      } else if (p.isAnnotationPresent(PathParam.class)) {
        name = p.getAnnotation(PathParam.class).value(); in = "path";
      } else if (p.isAnnotationPresent(HeaderParam.class)) {
        name = p.getAnnotation(HeaderParam.class).value(); in = "header";
      } else if (p.isAnnotationPresent(CookieParam.class)) {
        name = p.getAnnotation(CookieParam.class).value(); in = "cookie";
      } else if (p.isAnnotationPresent(FormParam.class)) {
        name = p.getAnnotation(FormParam.class).value(); in = "form";
      }
      if (in == null) {
        // the entity (request body)
        info.bodyType = p.getType();
        info.bodyGenericType = p.getParameterizedType();
        io.swagger.v3.oas.annotations.parameters.RequestBody rb =
            p.getAnnotation(io.swagger.v3.oas.annotations.parameters.RequestBody.class);
        if (rb != null) info.bodyDocs.add(rb);
        if (rb != null && rb.required()) info.bodyRequired = true;
      } else if (in.equals("form")) {
        ObjectNode schema = schemaForType(p.getType(),p.getParameterizedType());
        if (defaultValue != null) schema.set("default",convertValue(defaultValue,schema));
        if (doc != null) {
          schema = applySchema(schema,doc.schema());
          if (!doc.description().isEmpty()) schema.put("description",doc.description());
        }
        info.formFields.put(name,schema);
      } else {
        info.parameters.add(buildParameter(name,in,p.getType(),p.getParameterizedType(),
            defaultValue,in.equals("path"),doc));
      }
    }
    list.add(info);
    return list;
  }

  /**
   * Read a Spring MVC controller method.
   * @param rc the resource
   * @param m the method
   * @return the operations
   */
  protected List<OperationInfo> readSpringMethod(ResourceClass rc, Method m) {
    List<OperationInfo> list = new ArrayList<>();
    RequestMapping mm = AnnotatedElementUtils.findMergedAnnotation(m,RequestMapping.class);
    if (mm == null) return list;
    RequestMapping cm = AnnotatedElementUtils.findMergedAnnotation(rc.type,RequestMapping.class);
    String[] classPaths = (cm != null && cm.path().length > 0) ? cm.path() : new String[]{""};
    String[] methodPaths = (mm.path().length > 0) ? mm.path() : new String[]{""};
    RequestMethod[] httpMethods = (mm.method().length > 0) ? mm.method()
        : ((cm != null && cm.method().length > 0) ? cm.method() : new RequestMethod[]{RequestMethod.GET});
    List<String> consumes = new ArrayList<>(splitMediaTypes(mm.consumes().length > 0 ? mm.consumes()
        : (cm != null ? cm.consumes() : new String[0])));
    List<String> produces = new ArrayList<>(splitMediaTypes(mm.produces().length > 0 ? mm.produces()
        : (cm != null ? cm.produces() : new String[0])));

    for (String classPath: classPaths) {
      for (String methodPath: methodPaths) {
        for (RequestMethod rm: httpMethods) {
          OperationInfo info = new OperationInfo();
          info.httpMethod = rm.name().toLowerCase();
          info.path = joinPath(rc.prefix,classPath,methodPath);
          info.consumes.addAll(consumes);
          info.produces.addAll(produces);
          for (int i=0; i<m.getParameterCount(); i++) {
            MethodParameter mp = new SynthesizingMethodParameter(m,i);
            java.lang.reflect.Parameter p = m.getParameters()[i];
            io.swagger.v3.oas.annotations.Parameter doc = p.getAnnotation(io.swagger.v3.oas.annotations.Parameter.class);
            if (doc != null && doc.hidden()) continue;
            String fallbackName = p.isNamePresent() ? p.getName() : ("arg"+i);
            RequestParam rp = mp.getParameterAnnotation(RequestParam.class);
            PathVariable pv = mp.getParameterAnnotation(PathVariable.class);
            RequestHeader rh = mp.getParameterAnnotation(RequestHeader.class);
            CookieValue cv = mp.getParameterAnnotation(CookieValue.class);
            org.springframework.web.bind.annotation.RequestBody rb =
                mp.getParameterAnnotation(org.springframework.web.bind.annotation.RequestBody.class);
            if (rp != null) {
              if (Map.class.isAssignableFrom(p.getType()) && rp.name().isEmpty()) continue;
              String dv = ValueConstants.DEFAULT_NONE.equals(rp.defaultValue()) ? null : rp.defaultValue();
              if (!rm.name().equals("GET") && info.consumes.contains(FORM_MEDIA_TYPE)
                  && !p.getType().equals(org.springframework.web.multipart.MultipartFile.class)) {
                // an operation consuming a form: the parameter is sent within the request body,
                // not in the URL (keeps secrets such as tokens out of URLs and access logs)
                ObjectNode schema = schemaForType(p.getType(),p.getParameterizedType());
                if (dv != null) schema.set("default",convertValue(dv,schema));
                if (doc != null) {
                  schema = applySchema(schema,doc.schema());
                  if (!doc.description().isEmpty()) schema.put("description",doc.description());
                }
                info.formFields.put(nvl(rp.name(),fallbackName),schema);
              } else {
                info.parameters.add(buildParameter(nvl(rp.name(),fallbackName),"query",p.getType(),
                    p.getParameterizedType(),dv,rp.required() && dv == null,doc));
              }
            } else if (pv != null) {
              info.parameters.add(buildParameter(nvl(pv.name(),fallbackName),"path",p.getType(),
                  p.getParameterizedType(),null,true,doc));
            } else if (rh != null) {
              if (Map.class.isAssignableFrom(p.getType()) && rh.name().isEmpty()) continue;
              String dv = ValueConstants.DEFAULT_NONE.equals(rh.defaultValue()) ? null : rh.defaultValue();
              info.parameters.add(buildParameter(nvl(rh.name(),fallbackName),"header",p.getType(),
                  p.getParameterizedType(),dv,rh.required() && dv == null,doc));
            } else if (cv != null) {
              String dv = ValueConstants.DEFAULT_NONE.equals(cv.defaultValue()) ? null : cv.defaultValue();
              info.parameters.add(buildParameter(nvl(cv.name(),fallbackName),"cookie",p.getType(),
                  p.getParameterizedType(),dv,cv.required() && dv == null,doc));
            } else if (rb != null) {
              info.bodyType = p.getType();
              info.bodyGenericType = p.getParameterizedType();
              info.bodyRequired = rb.required();
              io.swagger.v3.oas.annotations.parameters.RequestBody rbDoc =
                  p.getAnnotation(io.swagger.v3.oas.annotations.parameters.RequestBody.class);
              if (rbDoc != null) info.bodyDocs.add(rbDoc);
            }
          }
          list.add(info);
        }
      }
    }
    return list;
  }

  /* ======================================================================= */

  /**
   * Add an operation to the document.
   * @param rc the resource
   * @param m the method
   * @param op the operation documentation (can be null)
   * @param info the operation info
   * @param classTags the class level tags
   */
  protected void addOperation(ResourceClass rc, Method m, Operation op, OperationInfo info, List<String> classTags) {
    Map<String,String> renamedPathParams = normalizeEquivalentPath(info);
    ObjectNode pathItem = paths.computeIfAbsent(info.path,k -> nf.objectNode());
    ObjectNode existing = (ObjectNode)pathItem.get(info.httpMethod);

    // documented parameters (@Operation.parameters and method level @Parameter)
    List<io.swagger.v3.oas.annotations.Parameter> docParams = new ArrayList<>();
    if (op != null) docParams.addAll(Arrays.asList(op.parameters()));
    docParams.addAll(Arrays.asList(m.getAnnotationsByType(io.swagger.v3.oas.annotations.Parameter.class)));
    List<ObjectNode> parameters = new ArrayList<>(info.parameters);
    for (io.swagger.v3.oas.annotations.Parameter dp: docParams) {
      if (dp.name().isEmpty()) continue;
      String dpName = renamedPathParams.getOrDefault(dp.name(),dp.name());
      ObjectNode match = null;
      for (ObjectNode pn: parameters) {
        boolean sameName = dpName.equals(pn.path("name").asText());
        boolean sameIn = (dp.in() == ParameterIn.DEFAULT) || dp.in().toString().equals(pn.path("in").asText());
        if (sameName && sameIn) {
          match = pn;
          break;
        }
      }
      if (dp.hidden()) {
        if (match != null) parameters.remove(match);
        continue;
      }
      if (match == null) {
        String in = (dp.in() == ParameterIn.DEFAULT) ? "query" : dp.in().toString();
        parameters.add(buildParameter(dpName,in,String.class,String.class,null,in.equals("path"),dp));
      } else {
        applyParameterDoc(match,dp);
      }
    }
    ensurePathParameters(info.path,parameters);

    // request body
    List<io.swagger.v3.oas.annotations.parameters.RequestBody> bodyDocs = new ArrayList<>(info.bodyDocs);
    if (op != null && isSet(op.requestBody())) bodyDocs.add(0,op.requestBody());
    io.swagger.v3.oas.annotations.parameters.RequestBody methodBody =
        m.getAnnotation(io.swagger.v3.oas.annotations.parameters.RequestBody.class);
    if (methodBody != null) bodyDocs.add(methodBody);
    ObjectNode requestBody = buildRequestBody(info,bodyDocs);

    // responses
    List<ApiResponse> docResponses = new ArrayList<>();
    if (op != null) docResponses.addAll(Arrays.asList(op.responses()));
    docResponses.addAll(Arrays.asList(m.getAnnotationsByType(ApiResponse.class)));
    ObjectNode responses = buildResponses(info,docResponses);

    if (existing != null) {
      mergeOperation(existing,op,parameters,requestBody,responses);
      return;
    }

    ObjectNode node = nf.objectNode();
    ArrayNode tagArray = node.putArray("tags");
    List<String> opTags = (op != null && op.tags().length > 0) ? Arrays.asList(op.tags()) : classTags;
    for (String t: opTags) {
      tagArray.add(t);
      tags.computeIfAbsent(t,k -> nf.objectNode().put("name",k));
    }
    if (op != null && !op.summary().isEmpty()) node.put("summary",op.summary());
    if (op != null && !op.description().isEmpty()) node.put("description",op.description());
    if (op != null && !op.externalDocs().url().isEmpty()) {
      ObjectNode ed = node.putObject("externalDocs").put("url",op.externalDocs().url());
      if (!op.externalDocs().description().isEmpty()) ed.put("description",op.externalDocs().description());
    }
    node.put("operationId",uniqueOperationId(op != null ? op.operationId() : "",rc,m,info));
    if ((op != null && op.deprecated()) || m.isAnnotationPresent(Deprecated.class)) {
      node.put("deprecated",true);
    }
    if (!parameters.isEmpty()) {
      ArrayNode pa = node.putArray("parameters");
      parameters.forEach(pa::add);
    }
    if (requestBody != null) node.set("requestBody",requestBody);
    node.set("responses",responses);
    if (op != null && op.security().length > 0) {
      node.set("security",buildSecurity(op.security()));
    } else {
      SecurityRequirement[] sr = m.getAnnotationsByType(SecurityRequirement.class);
      if (sr.length > 0) node.set("security",buildSecurity(sr));
    }
    pathItem.set(info.httpMethod,node);
  }

  /**
   * Merge an operation into an existing operation having the same path and http method
   * (e.g. JAX-RS methods differentiated by the consumed media type).
   */
  private void mergeOperation(ObjectNode existing, Operation op, List<ObjectNode> parameters,
      ObjectNode requestBody, ObjectNode responses) {
    if (op != null) {
      if (!op.summary().isEmpty() && !existing.hasNonNull("summary")) existing.put("summary",op.summary());
      if (!op.description().isEmpty() && !existing.hasNonNull("description")) existing.put("description",op.description());
    }
    if (!parameters.isEmpty()) {
      ArrayNode pa = existing.has("parameters") ? (ArrayNode)existing.get("parameters") : existing.putArray("parameters");
      for (ObjectNode p: parameters) {
        boolean found = false;
        for (JsonNode ep: pa) {
          if (ep.path("name").asText().equals(p.path("name").asText())
              && ep.path("in").asText().equals(p.path("in").asText())) {
            found = true;
            break;
          }
        }
        if (!found) pa.add(p);
      }
    }
    if (requestBody != null) {
      ObjectNode erb = (ObjectNode)existing.get("requestBody");
      if (erb == null) {
        existing.set("requestBody",requestBody);
      } else {
        if (!erb.hasNonNull("description") && requestBody.hasNonNull("description")) {
          erb.set("description",requestBody.get("description"));
        }
        mergeContent(erb,requestBody);
      }
    }
    ObjectNode er = (ObjectNode)existing.get("responses");
    responses.fields().forEachRemaining(e -> {
      if (!er.has(e.getKey())) {
        er.set(e.getKey(),e.getValue());
      } else {
        mergeContent((ObjectNode)er.get(e.getKey()),(ObjectNode)e.getValue());
      }
    });
  }

  private void mergeContent(ObjectNode target, ObjectNode source) {
    JsonNode sc = source.get("content");
    if (sc == null || !sc.isObject()) return;
    ObjectNode tc = target.has("content") ? (ObjectNode)target.get("content") : target.putObject("content");
    sc.fields().forEachRemaining(e -> {
      if (!tc.has(e.getKey())) tc.set(e.getKey(),e.getValue());
    });
  }

  /* ======================================================================= */

  /**
   * Build a parameter.
   */
  protected ObjectNode buildParameter(String name, String in, Class<?> type, Type genericType,
      String defaultValue, boolean required, io.swagger.v3.oas.annotations.Parameter doc) {
    ObjectNode p = nf.objectNode();
    p.put("name",name);
    p.put("in",in);
    if ("path".equals(in) || required) p.put("required",true);
    ObjectNode schema = schemaForType(type,genericType);
    if (defaultValue != null) schema.set("default",convertValue(defaultValue,schema));
    p.set("schema",schema);
    if (doc != null) applyParameterDoc(p,doc);
    return p;
  }

  /**
   * Apply parameter documentation.
   * @param p the parameter node
   * @param doc the documentation
   */
  protected void applyParameterDoc(ObjectNode p, io.swagger.v3.oas.annotations.Parameter doc) {
    if (!doc.description().isEmpty()) {
      ObjectNode tmp = nf.objectNode();
      tmp.put("name",p.path("name").asText());
      tmp.put("in",p.path("in").asText());
      tmp.put("description",doc.description());
      p.fields().forEachRemaining(e -> {
        if (!tmp.has(e.getKey())) tmp.set(e.getKey(),e.getValue());
      });
      p.removeAll();
      p.setAll(tmp);
    }
    if (doc.required() || "path".equals(p.path("in").asText())) p.put("required",true);
    if (doc.deprecated()) p.put("deprecated",true);
    if (doc.allowEmptyValue()) p.put("allowEmptyValue",true);
    if (doc.allowReserved()) p.put("allowReserved",true);
    if (doc.explode() == Explode.TRUE) p.put("explode",true);
    else if (doc.explode() == Explode.FALSE) p.put("explode",false);
    if (!doc.style().toString().isEmpty()) p.put("style",doc.style().toString());

    ObjectNode schema = p.has("schema") ? (ObjectNode)p.get("schema") : nf.objectNode();
    if (isSet(doc.array().schema()) || isSet(doc.array().items())) {
      ObjectNode arr = nf.objectNode().put("type","array");
      Schema itemSchema = isSet(doc.array().items()) ? doc.array().items() : doc.array().schema();
      JsonNode items = schema.has("items") ? schema.get("items") : nf.objectNode().put("type","string");
      arr.set("items",applySchema((ObjectNode)items.deepCopy(),itemSchema));
      if (doc.array().minItems() != Integer.MAX_VALUE) arr.put("minItems",doc.array().minItems());
      if (doc.array().maxItems() != Integer.MIN_VALUE) arr.put("maxItems",doc.array().maxItems());
      if (doc.array().uniqueItems()) arr.put("uniqueItems",true);
      schema = applySchema(arr,doc.array().arraySchema());
    } else {
      schema = applySchema(schema,doc.schema());
    }
    p.set("schema",schema);

    if (!doc.example().isEmpty()) {
      p.set("example",convertValue(doc.example(),schema));
    }
    ObjectNode examples = buildExamples(doc.examples(),schema,null);
    if (examples != null) p.set("examples",examples);
  }

  /**
   * OpenAPI does not allow equivalent templated paths (e.g. /items/{id} and /items/{featureId}).
   * If an equivalent path was already documented, the operation is moved to that path and its
   * path parameters are renamed accordingly (the names are only used for documentation, the
   * server matches by position).
   * @param info the operation info (path and parameters are updated)
   * @return the renamed path parameters (original name -&gt; documented name)
   */
  private Map<String,String> normalizeEquivalentPath(OperationInfo info) {
    Map<String,String> renamed = new HashMap<>();
    if (paths.containsKey(info.path) || !info.path.contains("{")) return renamed;
    String key = PATH_TEMPLATE.matcher(info.path).replaceAll("{}");
    for (String existing: paths.keySet()) {
      if (!PATH_TEMPLATE.matcher(existing).replaceAll("{}").equals(key)) continue;
      List<String> from = templateNames(info.path), to = templateNames(existing);
      for (int i=0; i<from.size() && i<to.size(); i++) {
        if (!from.get(i).equals(to.get(i))) renamed.put(from.get(i),to.get(i));
      }
      for (ObjectNode p: info.parameters) {
        String n = p.path("name").asText();
        if ("path".equals(p.path("in").asText()) && renamed.containsKey(n)) {
          p.put("name",renamed.get(n));
        }
      }
      info.path = existing;
      break;
    }
    return renamed;
  }

  private static List<String> templateNames(String path) {
    List<String> names = new ArrayList<>();
    Matcher matcher = PATH_TEMPLATE.matcher(path);
    while (matcher.find()) names.add(matcher.group(1));
    return names;
  }

  /**
   * Ensure that all path template variables are declared as path parameters.
   */
  private void ensurePathParameters(String path, List<ObjectNode> parameters) {
    Matcher matcher = PATH_TEMPLATE.matcher(path);
    while (matcher.find()) {
      String name = matcher.group(1);
      boolean found = false;
      for (ObjectNode p: parameters) {
        if ("path".equals(p.path("in").asText()) && name.equals(p.path("name").asText())) {
          found = true;
          break;
        }
      }
      if (!found) {
        ObjectNode p = nf.objectNode();
        p.put("name",name).put("in","path").put("required",true);
        p.putObject("schema").put("type","string");
        parameters.add(p);
      }
    }
    // remove path parameters that are not part of the path template
    parameters.removeIf(p -> "path".equals(p.path("in").asText())
        && !path.contains("{"+p.path("name").asText()+"}"));
  }

  /* ======================================================================= */

  /**
   * Build the request body.
   * @param info the operation info
   * @param docs the request body documentation
   * @return the request body (null if none)
   */
  protected ObjectNode buildRequestBody(OperationInfo info,
      List<io.swagger.v3.oas.annotations.parameters.RequestBody> docs) {
    boolean hasDocs = !docs.isEmpty();
    if (info.bodyType == null && info.formFields.isEmpty() && !hasDocs) return null;

    // media types
    List<String> mediaTypes = new ArrayList<>(info.consumes);
    if (mediaTypes.size() > 1) mediaTypes.remove(WILDCARD_MEDIA_TYPE);
    if (mediaTypes.isEmpty()) {
      Set<String> documented = new LinkedHashSet<>();
      for (io.swagger.v3.oas.annotations.parameters.RequestBody rb: docs) {
        for (Content c: rb.content()) {
          if (!c.mediaType().isEmpty()) documented.add(c.mediaType());
        }
      }
      if (!documented.isEmpty()) mediaTypes.addAll(documented);
      else if (!info.formFields.isEmpty()) mediaTypes.add(FORM_MEDIA_TYPE);
      else mediaTypes.add(DEFAULT_BODY_MEDIA_TYPE);
    }

    // base schema
    ObjectNode baseSchema;
    if (!info.formFields.isEmpty()) {
      baseSchema = nf.objectNode().put("type","object");
      ObjectNode props = baseSchema.putObject("properties");
      info.formFields.forEach(props::set);
    } else if (info.bodyType != null && MultivaluedMap.class.isAssignableFrom(info.bodyType)) {
      baseSchema = nf.objectNode().put("type","object");
      baseSchema.putObject("additionalProperties").put("type","string");
    } else if (info.bodyType != null) {
      baseSchema = schemaForType(info.bodyType,info.bodyGenericType);
    } else {
      baseSchema = nf.objectNode().put("type","string");
    }

    ObjectNode rb = nf.objectNode();
    boolean required = info.bodyRequired;
    for (io.swagger.v3.oas.annotations.parameters.RequestBody d: docs) {
      if (!d.description().isEmpty() && !rb.has("description")) rb.put("description",d.description());
      if (d.required()) required = true;
    }
    ObjectNode content = rb.putObject("content");
    for (String mt: mediaTypes) {
      content.putObject(mt).set("schema",baseSchema.deepCopy());
    }
    for (io.swagger.v3.oas.annotations.parameters.RequestBody d: docs) {
      applyContent(content,d.content(),mediaTypes);
    }
    if (required) rb.put("required",true);
    return rb;
  }

  /**
   * Build the responses.
   * @param info the operation info
   * @param docs the documented responses
   * @return the responses
   */
  protected ObjectNode buildResponses(OperationInfo info, List<ApiResponse> docs) {
    ObjectNode responses = nf.objectNode();
    List<String> produces = new ArrayList<>(info.produces);
    if (docs.isEmpty()) {
      ObjectNode r = responses.putObject("default").put("description","Operation response");
      if (!produces.isEmpty()) {
        ObjectNode content = r.putObject("content");
        for (String mt: produces) content.putObject(mt);
      }
      return responses;
    }
    for (ApiResponse d: docs) {
      String code = d.responseCode().isEmpty() ? "default" : d.responseCode();
      ObjectNode r = responses.has(code) ? (ObjectNode)responses.get(code) : responses.putObject(code);
      if (!r.has("description")) {
        r.put("description",d.description().isEmpty() ? "Response" : d.description());
      }
      if (d.headers().length > 0) {
        ObjectNode headers = r.has("headers") ? (ObjectNode)r.get("headers") : r.putObject("headers");
        for (Header h: d.headers()) {
          if (h.name().isEmpty() || h.hidden()) continue;
          ObjectNode hn = headers.putObject(h.name());
          if (!h.description().isEmpty()) hn.put("description",h.description());
          if (h.required()) hn.put("required",true);
          if (h.deprecated()) hn.put("deprecated",true);
          hn.set("schema",applySchema(nf.objectNode().put("type","string"),h.schema()));
        }
      }
      boolean success = code.startsWith("2") || code.equals("default");
      if (d.content().length > 0) {
        List<String> mts = produces.isEmpty() ? Arrays.asList(DEFAULT_BODY_MEDIA_TYPE) : produces;
        ObjectNode content = r.has("content") ? (ObjectNode)r.get("content") : r.putObject("content");
        applyContent(content,d.content(),mts);
      } else if (success && !produces.isEmpty() && !code.equals("202") && !code.equals("204")) {
        ObjectNode content = r.has("content") ? (ObjectNode)r.get("content") : r.putObject("content");
        for (String mt: produces) {
          if (!content.has(mt)) content.putObject(mt);
        }
      }
    }
    return responses;
  }

  /**
   * Apply documented content to a content map.
   * @param content the content map
   * @param docs the documented content
   * @param defaultMediaTypes media types for content without a media type
   */
  protected void applyContent(ObjectNode content, Content[] docs, List<String> defaultMediaTypes) {
    for (Content c: docs) {
      List<String> mts = c.mediaType().isEmpty() ? defaultMediaTypes : Arrays.asList(c.mediaType());
      for (String mt: mts) {
        ObjectNode node = content.has(mt) ? (ObjectNode)content.get(mt) : content.putObject(mt);
        ObjectNode schema = node.has("schema") ? (ObjectNode)node.get("schema") : null;
        if (isSet(c.array().schema()) || isSet(c.array().items())) {
          Schema itemSchema = isSet(c.array().items()) ? c.array().items() : c.array().schema();
          ObjectNode arr = nf.objectNode().put("type","array");
          arr.set("items",applySchema(nf.objectNode(),itemSchema));
          node.set("schema",applySchema(arr,c.array().arraySchema()));
        } else if (isSet(c.schema())) {
          node.set("schema",applySchema(schema != null ? schema : nf.objectNode(),c.schema()));
        }
        ObjectNode examples = buildExamples(c.examples(),(ObjectNode)node.get("schema"),mt);
        if (examples != null) {
          if (examples.size() == 1 && examples.has("_default")) {
            node.set("example",examples.get("_default").get("value"));
          } else {
            examples.remove("_default");
            node.set("examples",examples);
          }
        }
      }
    }
  }

  /**
   * Build examples.
   * @param docs the documented examples
   * @param schema the associated schema (can be null)
   * @param mediaType the media type (can be null)
   * @return the examples, null if none
   */
  protected ObjectNode buildExamples(ExampleObject[] docs, ObjectNode schema, String mediaType) {
    if (docs == null || docs.length == 0) return null;
    ObjectNode examples = nf.objectNode();
    int n = 0;
    for (ExampleObject e: docs) {
      n++;
      String name = e.name().isEmpty() ? (docs.length == 1 ? "_default" : ("example"+n)) : e.name();
      ObjectNode ex = examples.putObject(name);
      if (!e.summary().isEmpty()) ex.put("summary",e.summary());
      if (!e.description().isEmpty()) ex.put("description",e.description());
      if (!e.externalValue().isEmpty()) ex.put("externalValue",e.externalValue());
      if (!e.value().isEmpty()) ex.set("value",parseExampleValue(e.value(),schema,mediaType));
    }
    return examples;
  }

  private JsonNode parseExampleValue(String value, ObjectNode schema, String mediaType) {
    String v = value.trim();
    boolean jsonLike = (mediaType == null || mediaType.contains("json"))
        && (v.startsWith("{") || v.startsWith("["));
    if (jsonLike) {
      try {
        return mapper.readTree(v);
      } catch (Exception ex) {
        // not json, fall through
      }
    }
    if (schema != null && mediaType == null) return convertValue(value,schema);
    return nf.textNode(value);
  }

  /* ======================================================================= */

  /**
   * Build a schema for a java type.
   * @param type the type
   * @param genericType the generic type
   * @return the schema
   */
  protected ObjectNode schemaForType(Class<?> type, Type genericType) {
    ObjectNode s = nf.objectNode();
    if (type == null || type == String.class || type == char.class || type == Character.class
        || CharSequence.class.isAssignableFrom(type)) {
      s.put("type","string");
    } else if (type == boolean.class || type == Boolean.class) {
      s.put("type","boolean");
    } else if (type == int.class || type == Integer.class || type == short.class
        || type == Short.class || type == byte.class || type == Byte.class) {
      s.put("type","integer").put("format","int32");
    } else if (type == long.class || type == Long.class || type == BigInteger.class) {
      s.put("type","integer").put("format","int64");
    } else if (type == float.class || type == Float.class) {
      s.put("type","number").put("format","float");
    } else if (type == double.class || type == Double.class) {
      s.put("type","number").put("format","double");
    } else if (type == BigDecimal.class || Number.class.isAssignableFrom(type)) {
      s.put("type","number");
    } else if (Date.class.isAssignableFrom(type) || type.getName().startsWith("java.time.")) {
      s.put("type","string").put("format","date-time");
    } else if (type.isEnum()) {
      s.put("type","string");
      ArrayNode e = s.putArray("enum");
      for (Object c: type.getEnumConstants()) e.add(c.toString());
    } else if (type.isArray()) {
      if (type.getComponentType() == byte.class) {
        s.put("type","string").put("format","binary");
      } else {
        s.put("type","array");
        s.set("items",schemaForType(type.getComponentType(),type.getComponentType()));
      }
    } else if (Collection.class.isAssignableFrom(type)) {
      s.put("type","array");
      Class<?> itemType = String.class;
      if (genericType instanceof ParameterizedType) {
        Type[] args = ((ParameterizedType)genericType).getActualTypeArguments();
        if (args.length == 1 && args[0] instanceof Class) itemType = (Class<?>)args[0];
      }
      s.set("items",schemaForType(itemType,itemType));
    } else if (InputStream.class.isAssignableFrom(type)) {
      s.put("type","string").put("format","binary");
    } else {
      s.put("type","object");
    }
    return s;
  }

  /**
   * Apply a documented schema.
   * @param schema the schema node
   * @param doc the schema documentation
   * @return the schema node (may be a new node when a $ref is used)
   */
  protected ObjectNode applySchema(ObjectNode schema, Schema doc) {
    if (doc == null || !isSet(doc)) return schema;
    if (!doc.ref().isEmpty()) {
      String ref = doc.ref().startsWith("#") || doc.ref().contains("/")
          ? doc.ref() : ("#/components/schemas/"+doc.ref());
      return nf.objectNode().put("$ref",ref);
    }
    if (doc.implementation() != Void.class) {
      ObjectNode impl = schemaForType(doc.implementation(),doc.implementation());
      schema.removeAll();
      schema.setAll(impl);
    }
    if (!doc.type().isEmpty()) {
      if (!doc.type().equals(schema.path("type").asText())) {
        schema.remove("format");
        if (!"array".equals(doc.type())) schema.remove("items");
      }
      schema.put("type",doc.type());
      if ("array".equals(doc.type()) && !schema.has("items")) {
        schema.putObject("items").put("type","string");
      }
    }
    if (!doc.format().isEmpty()) schema.put("format",doc.format());
    if (!doc.title().isEmpty()) schema.put("title",doc.title());
    if (!doc.description().isEmpty()) schema.put("description",doc.description());
    if (!doc.pattern().isEmpty()) schema.put("pattern",doc.pattern());
    if (!doc.minimum().isEmpty()) schema.set("minimum",toNumber(doc.minimum()));
    if (!doc.maximum().isEmpty()) schema.set("maximum",toNumber(doc.maximum()));
    if (doc.minLength() > 0) schema.put("minLength",doc.minLength());
    if (doc.maxLength() != Integer.MAX_VALUE) schema.put("maxLength",doc.maxLength());
    if (doc.nullable()) schema.put("nullable",true);
    if (doc.readOnly()) schema.put("readOnly",true);
    if (doc.writeOnly()) schema.put("writeOnly",true);
    if (doc.deprecated()) schema.put("deprecated",true);
    ObjectNode target = schema;
    if ("array".equals(schema.path("type").asText()) && schema.get("items") instanceof ObjectNode) {
      target = (ObjectNode)schema.get("items"); // enum values apply to the array items
    }
    if (doc.allowableValues().length > 0) {
      ArrayNode e = target.putArray("enum");
      for (String v: doc.allowableValues()) e.add(convertValue(v,target));
    }
    if (!doc.defaultValue().isEmpty()) schema.set("default",convertValue(doc.defaultValue(),schema));
    if (!doc.example().isEmpty()) schema.set("example",convertValue(doc.example(),schema));
    return schema;
  }

  /**
   * Determine if a schema annotation carries information.
   */
  private boolean isSet(Schema s) {
    if (s == null) return false;
    return !s.type().isEmpty() || s.implementation() != Void.class || !s.ref().isEmpty()
        || s.allowableValues().length > 0 || !s.format().isEmpty() || !s.defaultValue().isEmpty()
        || !s.description().isEmpty() || !s.example().isEmpty() || !s.title().isEmpty()
        || !s.pattern().isEmpty() || !s.minimum().isEmpty() || !s.maximum().isEmpty()
        || s.maxLength() != Integer.MAX_VALUE || s.minLength() > 0 || s.nullable() || s.deprecated();
  }

  /**
   * Determine if a request body annotation carries information.
   */
  private boolean isSet(io.swagger.v3.oas.annotations.parameters.RequestBody rb) {
    return rb != null && (rb.content().length > 0 || !rb.description().isEmpty()
        || rb.required() || !rb.ref().isEmpty());
  }

  /**
   * Convert a string value to a json value according to the schema type.
   */
  private JsonNode convertValue(String value, ObjectNode schema) {
    String type = (schema != null) ? schema.path("type").asText() : "";
    try {
      switch (type) {
        case "boolean":
          if ("true".equalsIgnoreCase(value) || "false".equalsIgnoreCase(value)) {
            return nf.booleanNode(Boolean.parseBoolean(value));
          }
          break;
        case "integer":
          return nf.numberNode(Long.parseLong(value.trim()));
        case "number":
          return nf.numberNode(new BigDecimal(value.trim()));
        case "array":
        case "object":
          String v = value.trim();
          if (v.startsWith("[") || v.startsWith("{")) return mapper.readTree(v);
          break;
        default:
          break;
      }
    } catch (Exception ex) {
      // keep as text
    }
    return nf.textNode(value);
  }

  private JsonNode toNumber(String value) {
    try {
      return nf.numberNode(new BigDecimal(value.trim()));
    } catch (Exception ex) {
      return nf.textNode(value);
    }
  }

  /* ======================================================================= */

  /** An access rule derived from the server security configuration. */
  private static class AccessRule {
    final String pattern;
    final Set<String> methods; // upper case, null for any method
    final boolean anonymous;
    AccessRule(String pattern, Set<String> methods, boolean anonymous) {
      this.pattern = pattern;
      this.methods = methods;
      this.anonymous = anonymous;
    }
  }

  /**
   * Load the access rules in the order evaluated by the server
   * (public endpoints first, then the secured endpoint rules).
   * Rules requiring authentication or roles are anonymous=false.
   * Returns null if the security configuration is not available.
   */
  private List<AccessRule> loadAccessRules() {
    try {
      org.springframework.context.ApplicationContext ctx =
          com.esri.geoportal.context.GeoportalContext.getInstance().getApplicationContext();
      if (ctx == null) return null;
      List<AccessRule> rules = new ArrayList<>();
      for (String p: ctx.getBean(com.esri.geoportal.security.ConfigProperties.class).getPublicEndpointsList()) {
        rules.add(new AccessRule(p,null,true));
      }
      com.esri.geoportal.security.SecurityEndPointProp props =
          ctx.getBean(com.esri.geoportal.security.SecurityEndPointProp.class);
      if (props.getSecuredEndpoints() != null) {
        for (com.esri.geoportal.security.EndpointSecurityConfig c: props.getSecuredEndpoints()) {
          if (c == null || c.getPattern() == null || c.getPattern().trim().isEmpty()) continue;
          String roles = (c.getRoles() == null) ? "" : c.getRoles().trim();
          if (roles.isEmpty()) continue; // not enforced by the server
          Set<String> methods = null;
          if (c.getMethod() != null && !c.getMethod().trim().isEmpty()) {
            methods = new HashSet<>();
            for (String m: c.getMethod().split(",")) methods.add(m.trim().toUpperCase());
          }
          rules.add(new AccessRule(c.getPattern().trim(),methods,"permitAll".equalsIgnoreCase(roles)));
        }
      }
      return rules;
    } catch (Throwable t) {
      LOGGER.warn("OpenAPI: unable to read the security configuration, all operations will require authentication: "+t);
      return null;
    }
  }

  /**
   * Declare anonymous access (<code>security: []</code>) on the operations that the server
   * permits without authentication. Operations that already declare their own security keep it,
   * and all others inherit the global authentication requirement.
   */
  private void applyAnonymousAccess() {
    List<AccessRule> rules = loadAccessRules();
    if (rules == null || rules.isEmpty()) return;
    org.springframework.util.AntPathMatcher matcher = new org.springframework.util.AntPathMatcher();
    for (Map.Entry<String,ObjectNode> pe: paths.entrySet()) {
      String concrete = PATH_TEMPLATE.matcher(pe.getKey()).replaceAll("x");
      Iterator<Map.Entry<String,JsonNode>> it = pe.getValue().fields();
      while (it.hasNext()) {
        Map.Entry<String,JsonNode> op = it.next();
        String method = op.getKey().toUpperCase();
        if (!HTTP_METHOD_ORDER.contains(op.getKey()) || !op.getValue().isObject()) continue;
        ObjectNode opNode = (ObjectNode)op.getValue();
        if (opNode.has("security")) continue;
        for (AccessRule r: rules) {
          if (r.methods != null && !r.methods.contains(method)) continue;
          if (!matcher.match(r.pattern,concrete)) continue;
          if (r.anonymous) opNode.putArray("security");
          break; // first matching rule wins, as on the server
        }
      }
    }
  }

  private ArrayNode buildSecurity(SecurityRequirement[] requirements) {
    ArrayNode a = nf.arrayNode();
    for (SecurityRequirement r: requirements) {
      ObjectNode o = a.addObject();
      if (r.name().isEmpty()) continue; // empty requirement = anonymous access
      ArrayNode scopes = o.putArray(r.name());
      for (String s: r.scopes()) scopes.add(s);
    }
    return a;
  }

  /**
   * Make a unique operation id.
   */
  private String uniqueOperationId(String documented, ResourceClass rc, Method m, OperationInfo info) {
    String base = documented;
    if (base == null || base.isEmpty()) {
      String cn = rc.type.getSimpleName();
      base = Character.toLowerCase(cn.charAt(0))+cn.substring(1)+"_"+m.getName();
    }
    String id = base;
    if (operationIds.contains(id)) {
      id = base+"_"+info.httpMethod;
      int n = 2;
      while (operationIds.contains(id)) id = base+"_"+info.httpMethod+(n++);
    }
    operationIds.add(id);
    return id;
  }

  /**
   * Join path segments (normalizes slashes and strips JAX-RS template regular expressions).
   */
  protected static String joinPath(String... parts) {
    StringBuilder sb = new StringBuilder();
    for (String part: parts) {
      if (part == null) continue;
      for (String seg: part.split("/")) {
        if (seg.trim().isEmpty()) continue;
        sb.append("/").append(seg.trim());
      }
    }
    String path = (sb.length() == 0) ? "/" : sb.toString();
    return PATH_TEMPLATE_REGEX.matcher(path).replaceAll("{$1}");
  }

  private static List<String> splitMediaTypes(String[] values) {
    List<String> list = new ArrayList<>();
    if (values == null) return list;
    for (String v: values) {
      if (v == null) continue;
      for (String t: v.split(",")) {
        String mt = t.trim();
        if (!mt.isEmpty() && !list.contains(mt)) list.add(mt);
      }
    }
    return list;
  }

  private static boolean isHidden(Class<?> cls) {
    return cls.isAnnotationPresent(Hidden.class);
  }

  private static boolean isHidden(Method m) {
    return m.isAnnotationPresent(Hidden.class);
  }

  private static String nvl(String v, String fallback) {
    return (v == null || v.isEmpty()) ? fallback : v;
  }

  /**
   * Utility for debugging: generate and print the document.
   * @param args not used
   * @throws Exception if an exception occurs
   */
  public static void main(String[] args) throws Exception {
    ObjectNode doc = new OpenApiGenerator().generate();
    Map<String,String> ph = new HashMap<>();
    ph.put(PLACEHOLDER_CONTEXT_PATH,"/geoportal");
    ph.put(PLACEHOLDER_SERVER_URL,"/geoportal");
    String json = new ObjectMapper().writerWithDefaultPrettyPrinter().writeValueAsString(doc);
    for (Map.Entry<String,String> e: ph.entrySet()) json = json.replace(e.getKey(),e.getValue());
    System.out.println(json);
  }

}
