package com.gamerunner.app;

import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;

@CapacitorPlugin(name = "GameFiles")
public class GameFilesPlugin extends Plugin {

    private static final String META_FILENAME = "last_game.json";

    @PluginMethod
    public void clearGames(PluginCall call) {
        LocalGameAssetHandler.setActiveGameId(null);
        File root = LocalGameAssetHandler.getGamesRootDir(getContext());
        deleteRecursively(root);
        root.mkdirs();
        call.resolve();
    }

    @PluginMethod
    public void writeFileChunk(PluginCall call) {
        String rawGameId = call.getString("gameId", "");
        String rawPath = call.getString("path", "");
        String base64 = call.getString("base64", "");
        boolean append = Boolean.TRUE.equals(call.getBoolean("append", false));

        String gameId = rawGameId != null ? rawGameId.replaceAll("[^a-zA-Z0-9._-]", "") : "";
        String relPath = sanitizePath(rawPath);

        if (gameId.isEmpty() || relPath.isEmpty()) {
            call.reject("Invalid gameId or file path");
            return;
        }

        File root = LocalGameAssetHandler.getGamesRootDir(getContext());
        File gameDir = new File(root, gameId);
        File target = new File(gameDir, relPath);

        try {
            String canonicalGameDir = gameDir.getCanonicalPath() + File.separator;
            String canonicalTarget = target.getCanonicalPath();
            if (!canonicalTarget.startsWith(canonicalGameDir)) {
                call.reject("Invalid path traversal");
                return;
            }
            File parent = target.getParentFile();
            if (parent != null && !parent.exists()) {
                parent.mkdirs();
            }
            byte[] decoded = base64 != null && !base64.isEmpty()
                ? Base64.decode(base64, Base64.DEFAULT)
                : new byte[0];
            try (FileOutputStream fos = new FileOutputStream(target, append)) {
                fos.write(decoded);
            }
            call.resolve();
        } catch (Exception e) {
            call.reject("Failed to write game file: " + e.getMessage());
        }
    }

    @PluginMethod
    public void saveMeta(PluginCall call) {
        String metaJson = call.getString("metaJson", "");
        if (metaJson == null || metaJson.isEmpty()) {
            call.reject("Missing metadata");
            return;
        }
        try {
            JSObject parsed = new JSObject(metaJson);
            String gameId = parsed.getString("id");
            if (gameId != null && !gameId.isEmpty()) {
                LocalGameAssetHandler.setActiveGameId(gameId);
            }
        } catch (Exception ignored) {
            // ignore parse error here
        }
        File root = LocalGameAssetHandler.getGamesRootDir(getContext());
        File metaFile = new File(root, META_FILENAME);
        try (FileOutputStream fos = new FileOutputStream(metaFile, false)) {
            fos.write(metaJson.getBytes(StandardCharsets.UTF_8));
            call.resolve();
        } catch (IOException e) {
            call.reject("Failed to save metadata: " + e.getMessage());
        }
    }

    @PluginMethod
    public void getMeta(PluginCall call) {
        File root = LocalGameAssetHandler.getGamesRootDir(getContext());
        File metaFile = new File(root, META_FILENAME);
        JSObject result = new JSObject();
        if (!metaFile.exists() || !metaFile.isFile()) {
            result.put("metaJson", (String) null);
            call.resolve(result);
            return;
        }
        try (FileInputStream fis = new FileInputStream(metaFile);
             ByteArrayOutputStream baos = new ByteArrayOutputStream()) {
            byte[] buf = new byte[4096];
            int n;
            while ((n = fis.read(buf)) != -1) {
                baos.write(buf, 0, n);
            }
            String json = new String(baos.toByteArray(), StandardCharsets.UTF_8);
            JSObject parsed = new JSObject(json);
            String gameId = parsed.getString("id");
            String entryPath = parsed.getString("entryPath", "index.html");
            if (gameId == null || gameId.isEmpty()) {
                result.put("metaJson", (String) null);
                call.resolve(result);
                return;
            }
            File entryFile = new File(new File(root, gameId), sanitizePath(entryPath));
            boolean valid = entryFile.exists() && entryFile.isFile();
            if (valid) {
                LocalGameAssetHandler.setActiveGameId(gameId);
            }
            result.put("metaJson", valid ? json : null);
            call.resolve(result);
        } catch (Exception e) {
            result.put("metaJson", (String) null);
            call.resolve(result);
        }
    }

    private static String sanitizePath(String raw) {
        if (raw == null) return "";
        String normalized = raw.replace('\\', '/');
        StringBuilder sb = new StringBuilder();
        for (String part : normalized.split("/")) {
            if (part.isEmpty() || part.equals(".") || part.equals("..")) {
                continue;
            }
            if (sb.length() > 0) {
                sb.append('/');
            }
            sb.append(part);
        }
        return sb.toString();
    }

    private static void deleteRecursively(File file) {
        if (file == null || !file.exists()) return;
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) {
                for (File child : children) {
                    deleteRecursively(child);
                }
            }
        }
        file.delete();
    }
}
