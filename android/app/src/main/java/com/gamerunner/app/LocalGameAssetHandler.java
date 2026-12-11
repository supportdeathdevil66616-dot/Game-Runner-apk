package com.gamerunner.app;

import android.content.Context;
import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public final class LocalGameAssetHandler {

    private static final String GAMES_DIR_NAME = "gamerunner_games";
    private static final String META_FILENAME = "last_game.json";
    private static final Pattern REFERER_GAME_PATTERN = Pattern.compile("/__game__/([^/]+)/");
    private static volatile String activeGameId = null;

    private LocalGameAssetHandler() {}

    public static void setActiveGameId(String gameId) {
        activeGameId = gameId != null && !gameId.isEmpty() ? sanitizeSegment(gameId) : null;
    }

    public static String resolveActiveGameId(Context context) {
        if (activeGameId != null && !activeGameId.isEmpty()) {
            return activeGameId;
        }
        try {
            File metaFile = new File(getGamesRootDir(context), META_FILENAME);
            if (!metaFile.exists() || !metaFile.isFile()) {
                return null;
            }
            byte[] buf = new byte[(int) Math.min(metaFile.length(), 16384)];
            try (FileInputStream fis = new FileInputStream(metaFile)) {
                int n = fis.read(buf);
                if (n > 0) {
                    String json = new String(buf, 0, n, StandardCharsets.UTF_8);
                    org.json.JSONObject obj = new org.json.JSONObject(json);
                    String id = obj.optString("id", "");
                    if (!id.isEmpty()) {
                        activeGameId = sanitizeSegment(id);
                        return activeGameId;
                    }
                }
            }
        } catch (Exception ignored) {
            // ignore
        }
        return null;
    }

    private static boolean existsInParentPublicAssets(Context context, String relPath) {
        if (relPath == null || relPath.isEmpty()) return true;
        try (InputStream is = context.getAssets().open("public/" + relPath)) {
            return is != null;
        } catch (IOException e) {
            return false;
        }
    }

    public static File getGamesRootDir(Context context) {
        File dir = new File(context.getFilesDir(), GAMES_DIR_NAME);
        if (!dir.exists()) {
            dir.mkdirs();
        }
        return dir;
    }

    public static WebResourceResponse tryIntercept(Context context, WebResourceRequest request) {
        if (request == null || request.getUrl() == null) {
            return null;
        }

        Uri uri = request.getUrl();
        String host = uri.getHost();
        if (host == null || !host.equalsIgnoreCase("localhost")) {
            return null;
        }

        String path = uri.getPath();
        if (path == null) {
            return null;
        }

        if (path.equals("/__game__/ping")) {
            byte[] payload = "{\"ok\":true,\"mode\":\"native-android\"}".getBytes(StandardCharsets.UTF_8);
            Map<String, String> headers = new HashMap<>();
            headers.put("Cache-Control", "no-store");
            headers.put("Access-Control-Allow-Origin", "*");
            return new WebResourceResponse(
                "application/json",
                "UTF-8",
                200,
                "OK",
                headers,
                new ByteArrayInputStream(payload)
            );
        }

        if (path.startsWith("/__game__/")) {
            String rest = path.substring("/__game__/".length());
            int slashIdx = rest.indexOf('/');
            String rawGameId = slashIdx == -1 ? rest : rest.substring(0, slashIdx);
            String rawRelPath = slashIdx == -1 ? "index.html" : rest.substring(slashIdx + 1);
            String gameId = sanitizeSegment(Uri.decode(rawGameId));
            String relPath = sanitizeRelativePath(Uri.decode(rawRelPath));
            if (relPath.isEmpty()) {
                relPath = "index.html";
            }
            if (!gameId.isEmpty()) {
                setActiveGameId(gameId);
            }
            return serveGameFile(context, gameId, relPath, request, true);
        }

        // Referer-aware and activeGameId fallback for root-relative fetches inside a running game iframe
        if (
            !path.equals("/") &&
            !path.equals("/index.html") &&
            !path.startsWith("/vendor/") &&
            !path.equals("/sw.js") &&
            !path.equals("/manifest.webmanifest")
        ) {
            String relPath = sanitizeRelativePath(Uri.decode(path));
            if (!relPath.isEmpty()) {
                Map<String, String> reqHeaders = request.getRequestHeaders();
                if (reqHeaders != null) {
                    String referer = reqHeaders.get("Referer");
                    if (referer == null) {
                        referer = reqHeaders.get("referer");
                    }
                    if (referer != null) {
                        Matcher m = REFERER_GAME_PATTERN.matcher(referer);
                        if (m.find()) {
                            String gameId = sanitizeSegment(Uri.decode(m.group(1)));
                            if (!gameId.isEmpty()) {
                                WebResourceResponse res = serveGameFile(context, gameId, relPath, request, false);
                                if (res != null) return res;
                            }
                        }
                    }
                }

                String currentGameId = resolveActiveGameId(context);
                if (currentGameId != null && !existsInParentPublicAssets(context, relPath)) {
                    return serveGameFile(context, currentGameId, relPath, request, false);
                }
            }
        }

        return null;
    }

    private static WebResourceResponse serveGameFile(
        Context context,
        String gameId,
        String relPath,
        WebResourceRequest request,
        boolean return404IfMissing
    ) {
        if (gameId.isEmpty()) {
            return return404IfMissing ? notFoundResponse("Invalid game id") : null;
        }

        File gamesRoot = getGamesRootDir(context);
        File gameDir = new File(gamesRoot, gameId);
        File target = new File(gameDir, relPath);
        if (target.isDirectory()) {
            target = new File(target, "index.html");
        }

        try {
            String canonicalGameDir = gameDir.getCanonicalPath() + File.separator;
            String canonicalTarget = target.getCanonicalPath();
            if (!canonicalTarget.startsWith(canonicalGameDir)) {
                return return404IfMissing ? notFoundResponse("Forbidden path") : null;
            }
        } catch (IOException e) {
            return return404IfMissing ? notFoundResponse("Invalid path") : null;
        }

        if (!target.exists() || !target.isFile()) {
            return return404IfMissing ? notFoundResponse("Not found: " + relPath) : null;
        }

        String mimeType = getMimeType(target.getName());
        String encoding = isTextMime(mimeType) ? "UTF-8" : null;
        long totalLength = target.length();

        String rangeHeader = null;
        Map<String, String> reqHeaders = request.getRequestHeaders();
        if (reqHeaders != null) {
            rangeHeader = reqHeaders.get("Range");
            if (rangeHeader == null) {
                rangeHeader = reqHeaders.get("range");
            }
        }

        if (rangeHeader != null && rangeHeader.startsWith("bytes=") && totalLength > 0) {
            try {
                String spec = rangeHeader.substring("bytes=".length()).trim();
                int dashIdx = spec.indexOf('-');
                String startPart = dashIdx >= 0 ? spec.substring(0, dashIdx).trim() : spec;
                String endPart = dashIdx >= 0 ? spec.substring(dashIdx + 1).trim() : "";

                long start = startPart.isEmpty() ? 0L : Long.parseLong(startPart);
                long end = endPart.isEmpty() ? totalLength - 1 : Math.min(Long.parseLong(endPart), totalLength - 1);

                if (start >= 0 && start <= end && start < totalLength) {
                    long sliceLength = end - start + 1;
                    FileInputStream fis = new FileInputStream(target);
                    long skipped = fis.skip(start);
                    while (skipped < start) {
                        long more = fis.skip(start - skipped);
                        if (more <= 0) break;
                        skipped += more;
                    }
                    InputStream bounded = new BoundedInputStream(fis, sliceLength);
                    Map<String, String> headers = new HashMap<>();
                    headers.put("Accept-Ranges", "bytes");
                    headers.put("Content-Range", "bytes " + start + "-" + end + "/" + totalLength);
                    headers.put("Content-Length", String.valueOf(sliceLength));
                    headers.put("Cache-Control", "no-store");
                    headers.put("Access-Control-Allow-Origin", "*");
                    return new WebResourceResponse(mimeType, encoding, 206, "Partial Content", headers, bounded);
                }
            } catch (Exception ignored) {
                // Fall through to full 200 response
            }
        }

        try {
            FileInputStream fis = new FileInputStream(target);
            Map<String, String> headers = new HashMap<>();
            headers.put("Accept-Ranges", "bytes");
            headers.put("Content-Length", String.valueOf(totalLength));
            headers.put("Cache-Control", "no-store");
            headers.put("Access-Control-Allow-Origin", "*");
            return new WebResourceResponse(mimeType, encoding, 200, "OK", headers, fis);
        } catch (IOException e) {
            return return404IfMissing ? notFoundResponse("Read error") : null;
        }
    }

    private static WebResourceResponse notFoundResponse(String msg) {
        byte[] bytes = msg.getBytes(StandardCharsets.UTF_8);
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        return new WebResourceResponse(
            "text/plain",
            "UTF-8",
            404,
            "Not Found",
            headers,
            new ByteArrayInputStream(bytes)
        );
    }

    private static String sanitizeSegment(String raw) {
        if (raw == null) return "";
        return raw.replaceAll("[^a-zA-Z0-9._-]", "");
    }

    private static String sanitizeRelativePath(String raw) {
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

    private static boolean isTextMime(String mime) {
        return mime.startsWith("text/")
            || mime.equals("application/javascript")
            || mime.equals("application/json")
            || mime.equals("application/manifest+json")
            || mime.equals("model/gltf+json")
            || mime.equals("image/svg+xml")
            || mime.equals("application/xml");
    }

    private static String getMimeType(String filename) {
        String lower = filename.toLowerCase(Locale.US);
        int dot = lower.lastIndexOf('.');
        String ext = dot >= 0 ? lower.substring(dot + 1) : "";
        return switch (ext) {
            case "html", "htm" -> "text/html";
            case "js", "mjs", "cjs" -> "application/javascript";
            case "css" -> "text/css";
            case "json", "map" -> "application/json";
            case "webmanifest" -> "application/manifest+json";
            case "wasm" -> "application/wasm";
            case "glb" -> "model/gltf-binary";
            case "gltf" -> "model/gltf+json";
            case "svg" -> "image/svg+xml";
            case "png" -> "image/png";
            case "jpg", "jpeg" -> "image/jpeg";
            case "webp" -> "image/webp";
            case "gif" -> "image/gif";
            case "ico" -> "image/x-icon";
            case "ktx2" -> "image/ktx2";
            case "hdr" -> "image/vnd.radiance";
            case "mp3" -> "audio/mpeg";
            case "ogg", "oga" -> "audio/ogg";
            case "wav" -> "audio/wav";
            case "m4a", "aac" -> "audio/aac";
            case "flac" -> "audio/flac";
            case "mp4", "m4v" -> "video/mp4";
            case "webm" -> "video/webm";
            case "woff" -> "font/woff";
            case "woff2" -> "font/woff2";
            case "ttf" -> "font/ttf";
            case "otf" -> "font/otf";
            case "txt", "obj", "mtl", "glsl", "vert", "frag", "wgsl" -> "text/plain";
            case "xml" -> "application/xml";
            default -> "application/octet-stream";
        };
    }

    private static final class BoundedInputStream extends FilterInputStream {
        private long remaining;

        BoundedInputStream(InputStream in, long limit) {
            super(in);
            this.remaining = limit;
        }

        @Override
        public int read() throws IOException {
            if (remaining <= 0) return -1;
            int b = super.read();
            if (b != -1) remaining--;
            return b;
        }

        @Override
        public int read(byte[] b, int off, int len) throws IOException {
            if (remaining <= 0) return -1;
            int toRead = (int) Math.min(len, remaining);
            int n = super.read(b, off, toRead);
            if (n > 0) remaining -= n;
            return n;
        }
    }
}
