import java.nio.charset.StandardCharsets;
import java.sql.DriverManager;

// One embedded H2 operation per process. No listener, shell, or credentials from the user.
class WorkspaceDraft {
    public static void main(String[] args) throws Exception {
        String url = "jdbc:h2:file:" + args[0] + ";TRACE_LEVEL_FILE=0;WRITE_DELAY=0";
        try (var db = DriverManager.getConnection(url);
             var schema = db.createStatement()) {
            schema.execute("CREATE TABLE IF NOT EXISTS workspace_v1 (scope CHAR(64) PRIMARY KEY, draft CLOB NOT NULL)");
            if (args[2].equals("PUT")) {
                try (var put = db.prepareStatement("MERGE INTO workspace_v1 (scope, draft) KEY(scope) VALUES (?, ?)")) {
                    put.setString(1, args[1]);
                    put.setString(2, new String(System.in.readAllBytes(), StandardCharsets.UTF_8));
                    put.executeUpdate();
                }
            } else {
                try (var get = db.prepareStatement("SELECT draft FROM workspace_v1 WHERE scope = ?")) {
                    get.setString(1, args[1]);
                    try (var row = get.executeQuery()) {
                        if (row.next()) System.out.write(row.getString(1).getBytes(StandardCharsets.UTF_8));
                    }
                }
            }
        }
    }
}
