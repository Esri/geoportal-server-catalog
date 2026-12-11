import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.sql.DriverManager;
import java.util.Base64;

// One embedded H2 operation per process. No listener, shell, or credentials from the user.
// DUMP exists only so the encrypted-storage migration can read drafts saved by earlier releases.
class WorkspaceDraft {
    static void dump(String path) throws Exception {
        try (var db = DriverManager.getConnection("jdbc:h2:file:" + path + ";IFEXISTS=TRUE;TRACE_LEVEL_FILE=0")) {
            try (var table = db.createStatement().executeQuery(
                    "SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = 'PUBLIC' AND TABLE_NAME = 'WORKSPACE_V1'")) {
                if (!table.next()) return; // The file exists but nothing was ever saved.
            }
            try (var rows = db.createStatement().executeQuery("SELECT scope, draft FROM workspace_v1")) {
                var out = new PrintStream(System.out, false, StandardCharsets.UTF_8);
                while (rows.next())
                    out.print(rows.getString(1) + "\t" + Base64.getEncoder().encodeToString(rows.getString(2).getBytes(StandardCharsets.UTF_8)) + "\n");
                out.flush();
            }
        }
    }

    public static void main(String[] args) throws Exception {
        if (args[2].equals("DUMP")) {
            dump(args[0]);
            return;
        }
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
