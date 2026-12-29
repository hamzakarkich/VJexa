package com.vjexa.app;

import android.content.Context;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.Build;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.URI;
import java.net.UnknownHostException;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import okhttp3.Dns;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;

/**
 * Native OkHttp-backed HTTP ping and WebSocket plugin for VJexa Mobile Remote.
 * Bypasses Android WebView cleartext/PNA networking restrictions while enforcing
 * strict LAN-only URL validation, no redirects, and token redaction on all errors.
 */
@CapacitorPlugin(
    name = "VjexaNativeRemote",
    permissions = {
        @Permission(
            alias = "localNetwork",
            strings = { "android.permission.ACCESS_LOCAL_NETWORK" }
        )
    }
)
public class VjexaNativeRemotePlugin extends Plugin {

    // Use string literal so this compiles cleanly on both compileSdk 36 and compileSdk 37+.
    private static final String LOCAL_NETWORK_PERMISSION = "android.permission.ACCESS_LOCAL_NETWORK";
    private static final int LOCAL_NETWORK_MIN_SDK = 37;
    private static final String LOCAL_NETWORK_DENIED_MSG =
        "Local network permission denied. Allow Nearby devices / Local network access in Android Settings for VJexa to connect to Desktop.";

    private static final int DEFAULT_TIMEOUT_MS = 4500;
    private static final int MIN_TIMEOUT_MS = 500;
    private static final int MAX_TIMEOUT_MS = 15000;
    private static final int MIN_PORT = 1024;
    private static final int MAX_PORT = 65535;
    private static final int WS_PING_INTERVAL_SECS = 20;
    private static final int MAX_ERROR_LEN = 180;
    private static final int MAX_PING_BODY_BYTES = 4096;

    private static final Pattern TOKEN_QUERY_PARAM_RE =
        Pattern.compile("([?&](?:token|pin)=)[^&\\s)'\"]+", Pattern.CASE_INSENSITIVE);
    private static final Pattern DIGITS_ONLY_RE = Pattern.compile("^[0-9]{1,8}$");
    private static final Pattern IPV4_RE =
        Pattern.compile("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$");
    private static final Pattern HOSTNAME_RE =
        Pattern.compile("^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$");
    private static final Pattern IPV6_RE = Pattern.compile("^[0-9A-Fa-f:.]+$");

    private final ExecutorService executor = Executors.newCachedThreadPool();
    private final OkHttpClient baseClient = new OkHttpClient();
    private final Object socketLock = new Object();
    private final AtomicLong socketSeq = new AtomicLong(0);

    private WebSocket activeSocket = null;
    private long activeSocketId = 0;
    private String activeSecretToken = "";

    private static final class ValidatedWsTarget {
        final String url;
        final String host;
        final String token;

        ValidatedWsTarget(String url, String host, String token) {
            this.url = url;
            this.host = host;
            this.token = token;
        }
    }

    private static final class ValidatedPingTarget {
        final String url;
        final String host;

        ValidatedPingTarget(String url, String host) {
            this.url = url;
            this.host = host;
        }
    }

    private static int clampTimeout(Integer raw) {
        if (raw == null) {
            return DEFAULT_TIMEOUT_MS;
        }
        return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, raw));
    }

    private static boolean hasControlOrWhitespace(String value) {
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c <= 0x20 || c == 0x7F) {
                return true;
            }
        }
        return false;
    }

    private static boolean isValidHost(String rawHost) {
        if (rawHost == null || rawHost.isEmpty() || hasControlOrWhitespace(rawHost)) {
            return false;
        }
        if (rawHost.startsWith("[") && rawHost.endsWith("]")) {
            String inner = rawHost.substring(1, rawHost.length() - 1);
            return inner.contains(":") && IPV6_RE.matcher(inner).matches();
        }
        Matcher ipv4 = IPV4_RE.matcher(rawHost);
        if (ipv4.matches()) {
            for (int g = 1; g <= 4; g++) {
                int octet;
                try {
                    octet = Integer.parseInt(ipv4.group(g));
                } catch (NumberFormatException ex) {
                    return false;
                }
                if (octet < 0 || octet > 255) {
                    return false;
                }
            }
            return true;
        }
        return HOSTNAME_RE.matcher(rawHost).matches();
    }

    private static boolean isPrivateLanIpv4(String host) {
        Matcher m = IPV4_RE.matcher(host);
        if (!m.matches()) {
            return false;
        }
        int a;
        int b;
        try {
            a = Integer.parseInt(m.group(1));
            b = Integer.parseInt(m.group(2));
        } catch (NumberFormatException ex) {
            return false;
        }
        if (a == 10) {
            return true;
        }
        if (a == 192 && b == 168) {
            return true;
        }
        return a == 172 && b >= 16 && b <= 31;
    }

    private static String extractTokenFromQuery(String query) {
        if (query == null || query.isEmpty()) {
            return null;
        }
        String[] pairs = query.split("&");
        String found = null;
        for (String pair : pairs) {
            int eq = pair.indexOf('=');
            if (eq <= 0) {
                return null;
            }
            String key = pair.substring(0, eq);
            String val = pair.substring(eq + 1);
            if (!"token".equals(key)) {
                return null;
            }
            if (found != null || !DIGITS_ONLY_RE.matcher(val).matches()) {
                return null;
            }
            found = val;
        }
        return found;
    }

    private static ValidatedPingTarget validatePingUrl(String raw) {
        if (raw == null) {
            return null;
        }
        String trimmed = raw.trim();
        if (trimmed.isEmpty() || hasControlOrWhitespace(trimmed) || trimmed.contains("\\")) {
            return null;
        }
        URI uri;
        try {
            uri = URI.create(trimmed);
        } catch (IllegalArgumentException ex) {
            return null;
        }
        if (!"http".equalsIgnoreCase(uri.getScheme())) {
            return null;
        }
        if (uri.getRawUserInfo() != null || uri.getRawFragment() != null || uri.getRawQuery() != null) {
            return null;
        }
        String host = uri.getHost();
        if (!isValidHost(host)) {
            return null;
        }
        int port = uri.getPort();
        if (port < MIN_PORT || port > MAX_PORT) {
            return null;
        }
        String path = uri.getRawPath();
        if (!"/ping".equals(path) && !"/health".equals(path)) {
            return null;
        }
        String canonical = "http://" + host + ":" + port + path;
        return new ValidatedPingTarget(canonical, host);
    }

    private static ValidatedWsTarget validateWsUrl(String raw) {
        if (raw == null) {
            return null;
        }
        String trimmed = raw.trim();
        if (trimmed.isEmpty() || hasControlOrWhitespace(trimmed) || trimmed.contains("\\")) {
            return null;
        }
        URI uri;
        try {
            uri = URI.create(trimmed);
        } catch (IllegalArgumentException ex) {
            return null;
        }
        if (!"ws".equalsIgnoreCase(uri.getScheme())) {
            return null;
        }
        if (uri.getRawUserInfo() != null || uri.getRawFragment() != null) {
            return null;
        }
        String host = uri.getHost();
        if (!isValidHost(host)) {
            return null;
        }
        int port = uri.getPort();
        if (port < MIN_PORT || port > MAX_PORT) {
            return null;
        }
        String path = uri.getRawPath();
        if (!"/ws".equals(path)) {
            return null;
        }
        String token = extractTokenFromQuery(uri.getRawQuery());
        if (token == null) {
            return null;
        }
        String canonical = "ws://" + host + ":" + port + "/ws?token=" + token;
        return new ValidatedWsTarget(canonical, host, token);
    }

    private static String sanitizeError(String raw, String secretToken) {
        if (raw == null || raw.isEmpty()) {
            return "Connection failed";
        }
        String clean = TOKEN_QUERY_PARAM_RE.matcher(raw).replaceAll("$1[redacted]");
        if (secretToken != null && secretToken.length() >= 4) {
            clean = clean.replace(secretToken, "[redacted]");
        }
        clean = clean.replaceAll("\\s+", " ").trim();
        if (clean.length() > MAX_ERROR_LEN) {
            clean = clean.substring(0, MAX_ERROR_LEN - 3) + "...";
        }
        return clean.isEmpty() ? "Connection failed" : clean;
    }

    private static String formatThrowable(Throwable err, String secretToken) {
        if (err == null) {
            return "Connection failed";
        }
        String name = err.getClass().getSimpleName();
        String msg = err.getMessage();
        String combined = (msg == null || msg.trim().isEmpty()) ? name : (name + ": " + msg);
        return sanitizeError(combined, secretToken);
    }

    /**
     * On Samsung/Android devices connected to a no-internet Wi-Fi / Hotspot while Mobile Data
     * is active, the default route may point to cellular. Binding private LAN IPv4 traffic to
     * an active Wi-Fi/Ethernet/USB network prevents false ENETUNREACH/timeout errors.
     */
    private Network findLocalLanNetwork(String host) {
        if (!isPrivateLanIpv4(host)) {
            return null;
        }
        Context ctx = getContext();
        if (ctx == null) {
            return null;
        }
        try {
            ConnectivityManager cm =
                (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) {
                return null;
            }
            Network[] networks = cm.getAllNetworks();
            if (networks == null) {
                return null;
            }
            Network fallbackWifi = null;
            for (Network net : networks) {
                NetworkCapabilities caps = cm.getNetworkCapabilities(net);
                if (caps == null) {
                    continue;
                }
                if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
                    fallbackWifi = net;
                    break;
                }
                if (caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
                    || caps.hasTransport(NetworkCapabilities.TRANSPORT_USB)) {
                    if (fallbackWifi == null) {
                        fallbackWifi = net;
                    }
                }
            }
            return fallbackWifi;
        } catch (Throwable ignored) {
            return null;
        }
    }

    private OkHttpClient buildHttpClient(int timeoutMs, Network boundNetwork, boolean isWebSocket) {
        OkHttpClient.Builder builder = baseClient.newBuilder()
            .followRedirects(false)
            .followSslRedirects(false)
            .retryOnConnectionFailure(false)
            .connectTimeout(timeoutMs, TimeUnit.MILLISECONDS)
            .writeTimeout(timeoutMs, TimeUnit.MILLISECONDS);

        if (isWebSocket) {
            builder.readTimeout(0, TimeUnit.MILLISECONDS);
            builder.pingInterval(WS_PING_INTERVAL_SECS, TimeUnit.SECONDS);
        } else {
            builder.readTimeout(timeoutMs, TimeUnit.MILLISECONDS);
        }

        if (boundNetwork != null) {
            final Network targetNet = boundNetwork;
            builder.socketFactory(targetNet.getSocketFactory());
            builder.dns(new Dns() {
                @Override
                public List<InetAddress> lookup(String hostname) throws UnknownHostException {
                    return Arrays.asList(targetNet.getAllByName(hostname));
                }
            });
        }

        return builder.build();
    }

    private JSObject executePingOnce(ValidatedPingTarget target, int timeoutMs, Network boundNetwork)
        throws IOException {
        OkHttpClient client = buildHttpClient(timeoutMs, boundNetwork, false);
        Request req = new Request.Builder()
            .url(target.url)
            .header("Cache-Control", "no-store")
            .get()
            .build();

        try (Response resp = client.newCall(req).execute()) {
            int status = resp.code();
            String body = "";
            if (resp.body() != null) {
                try (InputStream in = resp.body().byteStream();
                     ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                    byte[] buf = new byte[1024];
                    int remaining = MAX_PING_BODY_BYTES;
                    while (remaining > 0) {
                        int n = in.read(buf, 0, Math.min(buf.length, remaining));
                        if (n <= 0) {
                            break;
                        }
                        out.write(buf, 0, n);
                        remaining -= n;
                    }
                    body = out.toString("UTF-8");
                }
            }
            JSObject result = new JSObject();
            result.put("ok", resp.isSuccessful());
            result.put("status", status);
            result.put("body", body);
            result.put("error", resp.isSuccessful() ? "" : ("HTTP " + status));
            return result;
        }
    }

    private boolean hasLocalNetworkPermission() {
        if (Build.VERSION.SDK_INT < LOCAL_NETWORK_MIN_SDK) {
            return true;
        }
        Context ctx = getContext();
        if (ctx == null) {
            return false;
        }
        try {
            return ContextCompat.checkSelfPermission(ctx, LOCAL_NETWORK_PERMISSION)
                == PackageManager.PERMISSION_GRANTED;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private void resolveLocalNetworkStatus(PluginCall call, boolean granted) {
        JSObject res = new JSObject();
        res.put("granted", granted);
        if (!granted) {
            res.put("message", LOCAL_NETWORK_DENIED_MSG);
        }
        call.resolve(res);
    }

    @PluginMethod
    public void requestLocalNetworkPermission(PluginCall call) {
        if (hasLocalNetworkPermission()) {
            resolveLocalNetworkStatus(call, true);
            return;
        }
        try {
            requestPermissionForAlias("localNetwork", call, "localNetworkPermissionCallback");
        } catch (Throwable ignored) {
            resolveLocalNetworkStatus(call, false);
        }
    }

    @PermissionCallback
    private void localNetworkPermissionCallback(PluginCall call) {
        resolveLocalNetworkStatus(call, hasLocalNetworkPermission());
    }

    @PermissionCallback
    private void localNetworkPingCallback(PluginCall call) {
        if (!hasLocalNetworkPermission()) {
            JSObject denied = new JSObject();
            denied.put("ok", false);
            denied.put("status", JSObject.NULL);
            denied.put("body", "");
            denied.put("error", LOCAL_NETWORK_DENIED_MSG);
            call.resolve(denied);
            return;
        }
        executePingCall(call);
    }

    @PermissionCallback
    private void localNetworkConnectCallback(PluginCall call) {
        if (!hasLocalNetworkPermission()) {
            JSObject errEvent = new JSObject();
            errEvent.put("message", LOCAL_NETWORK_DENIED_MSG);
            errEvent.put("httpStatus", JSObject.NULL);
            notifyListeners("error", errEvent);
            call.reject(LOCAL_NETWORK_DENIED_MSG);
            return;
        }
        executeConnectCall(call);
    }

    @PluginMethod
    public void ping(PluginCall call) {
        String rawUrl = call.getString("url", "");
        ValidatedPingTarget target = validatePingUrl(rawUrl);

        if (target == null) {
            JSObject bad = new JSObject();
            bad.put("ok", false);
            bad.put("status", JSObject.NULL);
            bad.put("body", "");
            bad.put("error", "Invalid LAN ping URL");
            call.resolve(bad);
            return;
        }

        if (!hasLocalNetworkPermission()) {
            try {
                requestPermissionForAlias("localNetwork", call, "localNetworkPingCallback");
            } catch (Throwable ignored) {
                JSObject denied = new JSObject();
                denied.put("ok", false);
                denied.put("status", JSObject.NULL);
                denied.put("body", "");
                denied.put("error", LOCAL_NETWORK_DENIED_MSG);
                call.resolve(denied);
            }
            return;
        }

        executePingCall(call);
    }

    private void executePingCall(PluginCall call) {
        String rawUrl = call.getString("url", "");
        final int timeoutMs = clampTimeout(call.getInt("timeoutMs", DEFAULT_TIMEOUT_MS));
        final ValidatedPingTarget target = validatePingUrl(rawUrl);

        if (target == null) {
            JSObject bad = new JSObject();
            bad.put("ok", false);
            bad.put("status", JSObject.NULL);
            bad.put("body", "");
            bad.put("error", "Invalid LAN ping URL");
            call.resolve(bad);
            return;
        }

        executor.execute(() -> {
            Network lanNetwork = findLocalLanNetwork(target.host);
            try {
                JSObject res = executePingOnce(target, timeoutMs, lanNetwork);
                call.resolve(res);
            } catch (IOException firstErr) {
                if (lanNetwork != null) {
                    // Fallback to default system route if bound Wi-Fi socket factory failed.
                    try {
                        JSObject fallbackRes = executePingOnce(target, timeoutMs, null);
                        call.resolve(fallbackRes);
                        return;
                    } catch (IOException secondErr) {
                        JSObject errRes = new JSObject();
                        errRes.put("ok", false);
                        errRes.put("status", JSObject.NULL);
                        errRes.put("body", "");
                        errRes.put("error", formatThrowable(secondErr, null));
                        call.resolve(errRes);
                        return;
                    }
                }
                JSObject errRes = new JSObject();
                errRes.put("ok", false);
                errRes.put("status", JSObject.NULL);
                errRes.put("body", "");
                errRes.put("error", formatThrowable(firstErr, null));
                call.resolve(errRes);
            } catch (Throwable unexpected) {
                JSObject errRes = new JSObject();
                errRes.put("ok", false);
                errRes.put("status", JSObject.NULL);
                errRes.put("body", "");
                errRes.put("error", formatThrowable(unexpected, null));
                call.resolve(errRes);
            }
        });
    }

    private void closeActiveSocketInternal(int code, String reason) {
        WebSocket prev;
        synchronized (socketLock) {
            prev = activeSocket;
            activeSocket = null;
            activeSocketId = 0;
            activeSecretToken = "";
        }
        if (prev != null) {
            try {
                prev.close(code, reason);
            } catch (Throwable ignored) {
                prev.cancel();
            }
        }
    }

    @PluginMethod
    public void connect(PluginCall call) {
        String rawUrl = call.getString("url", "");
        ValidatedWsTarget target = validateWsUrl(rawUrl);

        if (target == null) {
            JSObject errEvent = new JSObject();
            errEvent.put("message", "Invalid LAN WebSocket URL");
            errEvent.put("httpStatus", JSObject.NULL);
            notifyListeners("error", errEvent);
            call.reject("Invalid LAN WebSocket URL");
            return;
        }

        if (!hasLocalNetworkPermission()) {
            try {
                requestPermissionForAlias("localNetwork", call, "localNetworkConnectCallback");
            } catch (Throwable ignored) {
                JSObject errEvent = new JSObject();
                errEvent.put("message", LOCAL_NETWORK_DENIED_MSG);
                errEvent.put("httpStatus", JSObject.NULL);
                notifyListeners("error", errEvent);
                call.reject(LOCAL_NETWORK_DENIED_MSG);
            }
            return;
        }

        executeConnectCall(call);
    }

    private void executeConnectCall(PluginCall call) {
        String rawUrl = call.getString("url", "");
        int timeoutMs = clampTimeout(call.getInt("timeoutMs", DEFAULT_TIMEOUT_MS));
        ValidatedWsTarget target = validateWsUrl(rawUrl);

        if (target == null) {
            JSObject errEvent = new JSObject();
            errEvent.put("message", "Invalid LAN WebSocket URL");
            errEvent.put("httpStatus", JSObject.NULL);
            notifyListeners("error", errEvent);
            call.reject("Invalid LAN WebSocket URL");
            return;
        }

        // Close any previous socket before opening a new one (single active socket guarantee).
        closeActiveSocketInternal(1000, "Reconnecting");

        final long mySocketId = socketSeq.incrementAndGet();
        final String secretToken = target.token;
        final Network lanNetwork = findLocalLanNetwork(target.host);

        startWebSocketAttempt(mySocketId, target, timeoutMs, secretToken, lanNetwork, lanNetwork != null);

        JSObject ok = new JSObject();
        ok.put("started", true);
        call.resolve(ok);
    }

    private void startWebSocketAttempt(
        final long mySocketId,
        final ValidatedWsTarget target,
        final int timeoutMs,
        final String secretToken,
        final Network boundNetwork,
        final boolean allowDefaultFallback
    ) {
        final OkHttpClient client = buildHttpClient(timeoutMs, boundNetwork, true);

        // OkHttp intentionally omits browser Origin headers; Desktop treats this as a native client.
        Request request = new Request.Builder()
            .url(target.url)
            .build();

        WebSocketListener listener = new WebSocketListener() {
            private volatile boolean didOpen = false;

            private boolean isCurrent() {
                synchronized (socketLock) {
                    return activeSocketId == mySocketId;
                }
            }

            @Override
            public void onOpen(WebSocket webSocket, Response response) {
                if (!isCurrent()) {
                    webSocket.close(1000, "Replaced");
                    return;
                }
                didOpen = true;
                notifyListeners("open", new JSObject());
            }

            @Override
            public void onMessage(WebSocket webSocket, String text) {
                if (!isCurrent()) {
                    return;
                }
                JSObject payload = new JSObject();
                payload.put("data", text);
                notifyListeners("message", payload);
            }

            @Override
            public void onClosing(WebSocket webSocket, int code, String reason) {
                webSocket.close(code, reason);
            }

            @Override
            public void onClosed(WebSocket webSocket, int code, String reason) {
                boolean wasCurrent;
                synchronized (socketLock) {
                    wasCurrent = (activeSocketId == mySocketId);
                    if (wasCurrent) {
                        activeSocket = null;
                        activeSocketId = 0;
                        activeSecretToken = "";
                    }
                }
                if (!wasCurrent) {
                    return;
                }
                JSObject payload = new JSObject();
                payload.put("code", code);
                payload.put("reason", sanitizeError(reason == null ? "" : reason, secretToken));
                notifyListeners("close", payload);
            }

            @Override
            public void onFailure(WebSocket webSocket, Throwable t, Response response) {
                if (allowDefaultFallback && !didOpen && response == null && isCurrent()) {
                    // Retry once via default system route (helps USB tethering / Hotspot when Wi-Fi is also on).
                    startWebSocketAttempt(mySocketId, target, timeoutMs, secretToken, null, false);
                    return;
                }

                boolean wasCurrent;
                synchronized (socketLock) {
                    wasCurrent = (activeSocketId == mySocketId);
                    if (wasCurrent) {
                        activeSocket = null;
                        activeSocketId = 0;
                        activeSecretToken = "";
                    }
                }
                if (!wasCurrent) {
                    return;
                }

                Integer httpStatus = (response != null) ? response.code() : null;
                String safeMsg = (httpStatus != null)
                    ? ("HTTP " + httpStatus + (t != null && t.getMessage() != null ? (": " + formatThrowable(t, secretToken)) : ""))
                    : formatThrowable(t, secretToken);

                JSObject errPayload = new JSObject();
                errPayload.put("message", sanitizeError(safeMsg, secretToken));
                errPayload.put("httpStatus", httpStatus != null ? httpStatus : JSObject.NULL);
                notifyListeners("error", errPayload);

                JSObject closePayload = new JSObject();
                closePayload.put("code", httpStatus != null ? 1002 : 1006);
                closePayload.put("reason", sanitizeError(safeMsg, secretToken));
                notifyListeners("close", closePayload);
            }
        };

        synchronized (socketLock) {
            if (activeSocketId != 0 && activeSocketId != mySocketId) {
                return;
            }
            activeSocketId = mySocketId;
            activeSecretToken = secretToken;
            activeSocket = client.newWebSocket(request, listener);
        }
    }

    @PluginMethod
    public void send(PluginCall call) {
        String text = call.getString("text", null);
        if (text == null) {
            call.reject("Missing text payload");
            return;
        }
        WebSocket socket;
        synchronized (socketLock) {
            socket = activeSocket;
        }
        boolean sent = false;
        if (socket != null) {
            try {
                sent = socket.send(text);
            } catch (Throwable ignored) {
                sent = false;
            }
        }
        JSObject result = new JSObject();
        result.put("ok", sent);
        call.resolve(result);
    }

    @PluginMethod
    public void disconnect(PluginCall call) {
        closeActiveSocketInternal(1000, "Client closed");
        JSObject result = new JSObject();
        result.put("ok", true);
        call.resolve(result);
    }

    @Override
    protected void handleOnDestroy() {
        closeActiveSocketInternal(1000, "Activity destroyed");
        executor.shutdownNow();
        try {
            baseClient.connectionPool().evictAll();
            baseClient.dispatcher().executorService().shutdown();
        } catch (Throwable ignored) {
            // Best-effort cleanup on teardown.
        }
        super.handleOnDestroy();
    }
}
