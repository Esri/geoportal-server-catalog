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
package com.esri.geoportal.lib.elastic.http.util;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import com.esri.geoportal.base.metadata.MetadataDocument;
import com.esri.geoportal.base.util.DateUtil;
import com.esri.geoportal.base.util.JsonUtil;
import com.esri.geoportal.context.GeoportalContext;
import com.esri.geoportal.lib.elastic.ElasticContext;
import com.esri.geoportal.lib.elastic.http.ElasticClient;
import com.esri.geoportal.lib.elastic.util.FieldNames;
import com.esri.geoportal.lib.elastic.util.MurmurUtil;

import jakarta.json.Json;
import jakarta.json.JsonArray;
import jakarta.json.JsonObject;
import jakarta.json.JsonObjectBuilder;
import jakarta.json.JsonValue;

/**
 * Item utilities.
 */
public class ItemUtil {
	private static final Logger LOGGER = LoggerFactory.getLogger(ItemUtil.class);
  /**
   * Get the item source.
   * @param item the item
   * @return the item source
   */
  public JsonObject getItemSource(JsonObject item) {
    if (item != null && item.containsKey("_source")) {
      return item.getJsonObject("_source");
    }
    return null;
  }
  
  /**
   * Make a hash (Murmur).
   * @param bytes the bytes
   * @return the hash
   */
  public String makeHash(byte[] bytes) {
    return MurmurUtil.makeHash(bytes);
  }
  
  /**
   * Prepare meta information (mimetype,hash,date,size).
   * @param mimetype the mimetype
   * @param bytes the bytes
   * @return the meta information
   */
  public JsonObjectBuilder prepareXmlMeta(String mimetype, byte[] bytes) {
    String date = DateUtil.nowAsString();
    String hash = this.makeHash(bytes);
    long size = 0;
    if (bytes != null) size = bytes.length;
    return prepareXmlMeta(mimetype,hash,date,size);
  }

  /**
   * Prepare meta information (mimetype,hash,date,size).
   * @param mimetype the mimetype
   * @param hash the hash
   * @param date the current date
   * @param size the number of bytes
   * @return the meta information
   */
  public JsonObjectBuilder prepareXmlMeta(String mimetype, String hash, String date, long size) {
    JsonObjectBuilder jb = Json.createObjectBuilder();
    if (mimetype != null && mimetype.length() > 0) jb.add("mimetype",mimetype);
    if (hash != null && hash.length() > 0) jb.add("hash",hash);
    if (date != null && date.length() > 0) jb.add("date",date);
    if (size >= 0) jb.add("size",size);
    return jb;
  }
  
  /**
   * Read an item.
   * @param indexName the index name
   * @param typeName the type name
   * @param id the item id
   * @return the response string
   * @throws Exception if an exception occurs
   */
  public String readItem(String indexName, String typeName, String id) throws Exception {
    ElasticClient client = ElasticClient.newClient();
    String url = client.getItemUrl(indexName,typeName,id);
    String result = client.sendGet(url);
    return result;
  }
  
  /**
   * Read an item.
   * @param indexName the index name
   * @param typeName the type name
   * @param id  the item id
   * @return the item
   * @throws Exception if an exception occurs
   */
  public JsonObject readItemJson(String indexName, String typeName, String id) throws Exception {
    ElasticClient client = ElasticClient.newClient();
    String url = client.getItemUrl(indexName,typeName,id);
    JsonObject item;
    try {
        String result = client.sendGet(url);
        item = (JsonObject)JsonUtil.toJsonStructure(result);
    } catch (Exception e) {
        item = null;
    }
    return item;
  }
  
  /**
   * Read an item's XML.
   * @param indexName the index name
   * @param id the item id
   * @param itemSource the item _source
   * @return the xml
   * @throws Exception if an exception occurs
   */
  public String readXml(String indexName, String id, JsonObject itemSource) throws Exception {
    ElasticContext ec = GeoportalContext.getInstance().getElasticContext();
    // see if XML is in itemSource document (eg comes from a v6 index)
    // if not, then try the XML blob.
    String field = FieldNames.FIELD_SYS_XML;
    if (itemSource == null) {
      JsonObject item = readItemJson(indexName, ec.getActualItemIndexType(), id);
      itemSource = this.getItemSource(item);
    }
    if (itemSource != null && itemSource.containsKey(field)) {
      try {
        String xml = itemSource.getString(FieldNames.FIELD_SYS_XML);
        return xml;
      } catch (Exception e) {
    	  LOGGER.error(e.getMessage());
      }
    } else {
      ElasticClient client = ElasticClient.newClient();
      String url = client.getXmlUrl(indexName, ec.getXmlIndexType(), id);
      String result = client.sendGet(url);
      if (result != null && result.length() > 0) {
        JsonObject item = (JsonObject) JsonUtil.toJsonStructure(result);
        try {
          String xml = item.getJsonObject("_source").getString(FieldNames.FIELD_SYS_CLOB);
          return xml;
        } catch (Exception e) {
        	LOGGER.error(e.getMessage());
        }
      }
    }

    return null;
  }
  
  /**
   * Reads the XML hash.
   * @param ec the context
   * @param id the item id
   * @param itemSource the item _source
   * @return the hash
   * @throws Exception
   */
  public String readXmlHash(ElasticContext ec, String id, JsonObject itemSource) throws Exception {
    JsonObject meta = null;
    if (ec.getUseSeparateXmlItem()) {
      ElasticClient client = ElasticClient.newClient();
      String url = client.getXmlUrl(ec.getIndexName(),ec.getXmlIndexType(),id);
      String result = client.sendGet(url);
      if (result != null && result.length() > 0) {
        JsonObject item = (JsonObject)JsonUtil.toJsonStructure(result);
        try {
          String v = item.getJsonObject("_source").getString(FieldNames.FIELD_SYS_META);
          if (v != null && v.length() > 0) {
            meta = (JsonObject)JsonUtil.toJsonStructure(v);
          }
        } catch (Exception e) {
        	LOGGER.error(e.getMessage());
        }       
      }
    } else {
      if (itemSource == null) {
        JsonObject item = this.readItemJson(ec.getIndexName(),ec.getActualItemIndexType(),id);
        itemSource = this.getItemSource(item);
      }
      String field = FieldNames.FIELD_SYS_XMLMETA;
      if (itemSource != null && itemSource.containsKey(field)) {
        meta = itemSource.getJsonObject(field);
      }
    }
    if (meta != null && meta.containsKey("hash")) {
      return JsonUtil.getString(meta,"hash");
    }
    return null;
  }
  
  /**
   * Search for an item by file id.
   * @param indexName the index name
   * @param typeName the type name
   * @param fileid  the item fileidid
   * @return the item
   * @throws Exception if an exception occurs
   */
  public JsonObject searchForFileId(String indexName, String typeName, String fileid) throws Exception {
    if (fileid == null || fileid.length() == 0) return null;
    ElasticClient client = ElasticClient.newClient();
    String url = client.getTypeUrlForSearch(indexName);
    url += "/_search";
    String field = FieldNames.FIELD_FILEID;
    JsonObjectBuilder request = Json.createObjectBuilder();
    request.add("query",Json.createObjectBuilder().add(
      "term",Json.createObjectBuilder().add(field,fileid)
    ));
    String postData = request.build().toString();
    String contentType = "application/json;charset=utf-8";
    String result = client.sendPost(url,postData,contentType);
    JsonObject response = (JsonObject)JsonUtil.toJsonStructure(result);
    JsonObject hits = response.getJsonObject("hits");
    int total = (hits == null || !hits.containsKey("total"))? 0:
            hits.get("total").getValueType()==JsonValue.ValueType.NUMBER? hits.getInt("total"):
            hits.get("total").getValueType()!=JsonValue.ValueType.OBJECT? 0:
            !hits.getJsonObject("total").containsKey("value") || hits.getJsonObject("total").get("value").getValueType()!=JsonValue.ValueType.NUMBER? 0:
            hits.getJsonObject("total").getInt("value");
    // TODO what if there is more than one hit
    if (total == 1) {
      JsonArray hitsArray = hits.getJsonArray("hits");
      JsonObject item = hitsArray.getJsonObject(0);
      return item;
    }
    return null;
  }
  
  
  /**
   * Get the item source as a string.
   * @param item the item
   * @return the item source string
   */
  public String sourceAsString(JsonObject item) {
    JsonObject source = this.getItemSource(item);
    if (source != null) return source.toString();
    return null;
  }
  
  /**
   * Write an item.
   * @param ec the context
   * @param mdoc the metadata document
   * @param indexName the index name
   * @return the response
   * @throws Exception
   */
  public void writeItem(ElasticContext ec, MetadataDocument mdoc, 
      String indexName) throws Exception {
    String contentType = "application/json;charset=utf-8";
    ElasticClient client = ElasticClient.newClient();
    
    String itemId = mdoc.getItemId();
    String itemJson = mdoc.getJson();
    
    if (mdoc.getRequiresXmlWrite() && mdoc.hasXml()) {
      byte[] bytes = null;
      if (mdoc.hasXml()) {
        bytes = mdoc.getXml().getBytes("UTF-8");
      }
      JsonObjectBuilder meta = prepareXmlMeta("application/xml",bytes);
      if (ec.getUseSeparateXmlItem()) {
        JsonObjectBuilder xmlItem = Json.createObjectBuilder();
        xmlItem.add(FieldNames.FIELD_SYS_CLOB,mdoc.getXml());
        xmlItem.add(FieldNames.FIELD_SYS_ITEMID,itemId);
        xmlItem.add(FieldNames.FIELD_SYS_META,meta.build().toString());
        // FieldNames.FIELD_SYS_ITEMID, getItemId(),
        String xmlUrl = client.getXmlUrl(indexName,ec.getXmlIndexType(),itemId);
        ElasticClient.Response xmlResponse = client.executePut(xmlUrl,xmlItem.build().toString(),contentType);
        checkWriteResponse(xmlResponse,xmlUrl);
      } else {
        JsonObjectBuilder item = JsonUtil.newObjectBuilder(itemJson);
        item.add(FieldNames.FIELD_SYS_XML,mdoc.getXml());
        item.add(FieldNames.FIELD_SYS_XMLMETA,meta);
        itemJson = item.build().toString();
      }
    }
    String itemUrl = client.getItemUrl(indexName,ec.getActualItemIndexType(),itemId);
    ElasticClient.Response response = client.executePut(itemUrl,itemJson,contentType);
    checkWriteResponse(response,itemUrl);
  }
  
  /**
   * Check the Elasticsearch/OpenSearch response of a write (index) request.
   * The HTTP status is validated first (any non-2xx status is a failure, regardless
   * of the shape of the body), then the body is inspected for error/result members.
   * @param httpResponse the HTTP response (status + body)
   * @param url the request URL
   * @throws Exception if the write failed
   */
  private void checkWriteResponse(ElasticClient.Response httpResponse, String url) throws Exception {
    if (httpResponse == null) {
      throw new Exception("Write failed: no response from "+url);
    }
    int status = httpResponse.getStatus();
    String result = httpResponse.getBody();
    if (!httpResponse.isSuccess()) {
      String msg = extractErrorMessage(result);
      LOGGER.error("Write failed (HTTP "+status+") "+url+" : "+result);
      throw new Exception("Write failed (HTTP "+status+")"+(msg != null? ": "+msg: ""));
    }
    if (result == null || result.trim().length() == 0) {
      throw new Exception("Write failed: empty response from "+url);
    }
    JsonObject response;
    try {
      response = (JsonObject)JsonUtil.toJsonStructure(result);
    } catch (Exception e) {
      throw new Exception("Write failed: invalid response from "+url+": "+result,e);
    }
    if (response.containsKey("error")) {
      String msg = extractErrorMessage(result);
      LOGGER.error("Write failed (HTTP "+status+") "+url+" : "+result);
      throw new Exception("Write failed (HTTP "+status+"): "+msg);
    }
    if (response.containsKey("result")) {
      String r = JsonUtil.getString(response,"result");
      if (r != null && !"created".equals(r) && !"updated".equals(r) && !"noop".equals(r)) {
        throw new Exception("Write failed: result="+r);
      }
    }
  }
  
  /**
   * Extract a human readable error message from an error response body.
   * Handles Elasticsearch/OpenSearch style ({"error":{"type","reason"}} or {"error":"..."})
   * as well as generic bodies ({"message":"..."}, {"Message":"..."}) and plain text.
   * @param body the response body
   * @return the message (may be null)
   */
  private String extractErrorMessage(String body) {
    if (body == null || body.trim().length() == 0) return null;
    try {
      Object o = JsonUtil.toJsonStructure(body);
      if (o instanceof JsonObject) {
        JsonObject jo = (JsonObject)o;
        if (jo.containsKey("error")) {
          JsonValue err = jo.get("error");
          if (err.getValueType() == JsonValue.ValueType.OBJECT) {
            JsonObject eo = (JsonObject)err;
            return JsonUtil.getString(eo,"type")+": "+JsonUtil.getString(eo,"reason");
          } else if (err.getValueType() == JsonValue.ValueType.STRING) {
            return jo.getString("error");
          }
          return err.toString();
        }
        for (String k: new String[]{"message","Message"}) {
          if (jo.containsKey(k)) {
            JsonValue v = jo.get(k);
            return v.getValueType() == JsonValue.ValueType.STRING? jo.getString(k): v.toString();
          }
        }
      }
    } catch (Exception e) {
      // not JSON, fall through
    }
    String s = body.trim();
    return s.length() > 500? s.substring(0,500)+"...": s;
  }
  
}
