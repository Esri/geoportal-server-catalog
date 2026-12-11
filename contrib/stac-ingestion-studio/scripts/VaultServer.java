import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.Base64;

// Long-lived helper that owns Studio's encrypted H2 file. It opens no listener and evaluates no SQL from its caller:
// stdin carries one request per line (tab-separated; namespaces and keys are base64) and only the fixed operations below exist.
// The file key arrives on the first stdin line, never in argv or the environment. Values are sealed by Node before they
// get here, so this process only ever stores opaque ASCII text.
public class VaultServer {
    static final Base64.Decoder IN = Base64.getDecoder();
    static final Base64.Encoder OUT = Base64.getEncoder();
    static final int MAX_PAGE_CHARS = 24 * 1024 * 1024;
    static PrintStream out;
    static Connection db;

    static String decode(String text) { return new String(IN.decode(text), StandardCharsets.UTF_8); }
    static String encode(String text) { return OUT.encodeToString(text.getBytes(StandardCharsets.UTF_8)); }
    static String like(String prefix) { return prefix.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"; }

    static void reply(String line) {
        out.print(line);
        out.print('\n');
        out.flush();
    }

    static String failureCode(SQLException error) {
        int code = error.getErrorCode();
        if (code == 90020) return "locked";
        if (code == 28000 || code == 90049 || code == 90030 || code == 90025) return "wrongkey";
        return "failed";
    }

    public static void main(String[] args) throws Exception {
        out = new PrintStream(System.out, false, StandardCharsets.UTF_8);
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        String[] hello = String.valueOf(in.readLine()).split("\t", -1);
        if (args.length != 1 || hello.length != 3 || !hello[0].equals("key")) {
            reply("fatal\tbad_request\t0");
            System.exit(2);
        }
        try {
            String url = "jdbc:h2:file:" + args[0] + ";CIPHER=AES;TRACE_LEVEL_FILE=0;WRITE_DELAY=0";
            db = DriverManager.getConnection(url, "studio", decode(hello[1]) + " " + decode(hello[2]));
            try (var schema = db.createStatement()) {
                schema.execute("CREATE TABLE IF NOT EXISTS vault_entries (ns VARCHAR(64) NOT NULL, k VARCHAR(512) NOT NULL, "
                    + "v VARCHAR(1000000000) NOT NULL, ts BIGINT NOT NULL, PRIMARY KEY (ns, k))");
            }
        } catch (SQLException error) {
            reply("fatal\t" + failureCode(error) + "\t" + error.getErrorCode());
            System.exit(3);
        }
        try (var version = db.createStatement(); var row = version.executeQuery("SELECT H2VERSION()")) {
            row.next();
            reply("ready\t" + row.getString(1));
        }
        String line;
        while ((line = in.readLine()) != null) {
            String[] parts = line.split("\t", -1);
            String id = parts[0];
            try {
                reply(id + "\t" + run(parts));
            } catch (SQLException error) {
                reply(id + "\terr\t" + failureCode(error) + "\t" + error.getErrorCode());
            } catch (RuntimeException error) {
                reply(id + "\terr\tbad_request\t0");
            }
        }
        db.close();
    }

    static boolean put(String ns, String k, String v, boolean onlyIfAbsent) throws SQLException {
        String sql = onlyIfAbsent ? "INSERT INTO vault_entries (ns, k, v, ts) VALUES (?, ?, ?, ?)"
            : "MERGE INTO vault_entries (ns, k, v, ts) KEY (ns, k) VALUES (?, ?, ?, ?)";
        try (PreparedStatement statement = db.prepareStatement(sql)) {
            statement.setString(1, ns);
            statement.setString(2, k);
            statement.setString(3, v);
            statement.setLong(4, System.currentTimeMillis());
            statement.executeUpdate();
            return true;
        } catch (SQLException error) {
            if (onlyIfAbsent && error.getErrorCode() == 23505) return false;
            throw error;
        }
    }

    static int remove(String ns, String k) throws SQLException {
        try (PreparedStatement statement = db.prepareStatement("DELETE FROM vault_entries WHERE ns = ? AND k = ?")) {
            statement.setString(1, ns);
            statement.setString(2, k);
            return statement.executeUpdate();
        }
    }

    static String page(String ns, String prefix, String after, int limit, boolean withValues) throws SQLException {
        int allowed = Math.min(Math.max(limit, 1), 1000);
        String columns = withValues ? "k, ts, v" : "k, ts";
        try (PreparedStatement statement = db.prepareStatement("SELECT " + columns + " FROM vault_entries WHERE ns = ? "
            + "AND k LIKE ? ESCAPE '\\' AND k > ? ORDER BY k LIMIT ?")) {
            statement.setString(1, ns);
            statement.setString(2, like(prefix));
            statement.setString(3, after);
            statement.setInt(4, allowed + 1);
            StringBuilder body = new StringBuilder();
            int count = 0;
            boolean more = false;
            try (ResultSet rows = statement.executeQuery()) {
                while (rows.next()) {
                    if (count == allowed || (body.length() > MAX_PAGE_CHARS && count > 0)) { more = true; break; }
                    body.append('\t').append(encode(rows.getString(1))).append('\t').append(rows.getLong(2));
                    if (withValues) body.append('\t').append(rows.getString(3));
                    count++;
                }
            }
            return "ok\t" + (more ? "more" : "end") + "\t" + count + body;
        }
    }

    static String run(String[] p) throws SQLException {
        switch (p[1]) {
            case "ping":
                return "ok";
            case "get": {
                try (PreparedStatement statement = db.prepareStatement("SELECT v FROM vault_entries WHERE ns = ? AND k = ?")) {
                    statement.setString(1, decode(p[2]));
                    statement.setString(2, decode(p[3]));
                    try (ResultSet row = statement.executeQuery()) {
                        return row.next() ? "ok\t" + row.getString(1) : "none";
                    }
                }
            }
            case "put":
                put(decode(p[2]), decode(p[3]), p[4], false);
                return "ok";
            case "insert":
                return put(decode(p[2]), decode(p[3]), p[4], true) ? "ok" : "exists";
            case "delete":
                return "ok\t" + remove(decode(p[2]), decode(p[3]));
            case "deleteprefix": {
                try (PreparedStatement statement = db.prepareStatement("DELETE FROM vault_entries WHERE ns = ? AND k LIKE ? ESCAPE '\\'")) {
                    statement.setString(1, decode(p[2]));
                    statement.setString(2, like(decode(p[3])));
                    return "ok\t" + statement.executeUpdate();
                }
            }
            case "list":
                return page(decode(p[2]), decode(p[3]), decode(p[4]), Integer.parseInt(p[5]), false);
            case "scan":
                return page(decode(p[2]), decode(p[3]), decode(p[4]), Integer.parseInt(p[5]), true);
            case "batch": {
                String[] steps = decode(p[2]).split("\n", -1);
                for (String step : steps) {
                    String op = step.split("\t", -1)[0];
                    if (!op.equals("put") && !op.equals("insert") && !op.equals("delete")) return "err\tbad_request\t0";
                }
                db.setAutoCommit(false);
                try {
                    for (int index = 0; index < steps.length; index++) {
                        String[] s = steps[index].split("\t", -1);
                        if (s[0].equals("delete")) remove(decode(s[1]), decode(s[2]));
                        else if (!put(decode(s[1]), decode(s[2]), s[3], s[0].equals("insert"))) {
                            db.rollback();
                            return "exists\t" + index;
                        }
                    }
                    db.commit();
                    return "ok";
                } catch (SQLException | RuntimeException error) {
                    db.rollback();
                    throw error;
                } finally {
                    db.setAutoCommit(true);
                }
            }
            default:
                return "err\tbad_request\t0";
        }
    }
}
