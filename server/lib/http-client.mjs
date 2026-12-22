/**
 * Zero-dependency HTTP/HTTPS JSON client with native `fetch` and optional HTTP/HTTPS CONNECT proxy support.
 */
import http from "node:http"
import https from "node:https"
import tls from "node:tls"

function parseJsonSafe(text) {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function combineSignals(timeoutMs, externalSignal) {
  const signals = []
  if (timeoutMs > 0) signals.push(AbortSignal.timeout(timeoutMs))
  if (externalSignal) signals.push(externalSignal)
  if (signals.length === 0) return undefined
  if (signals.length === 1) return signals[0]
  return AbortSignal.any(signals)
}

async function requestViaHttpProxy(targetUrl, proxyUrl, opts) {
  const target = new URL(targetUrl)
  const proxy = new URL(proxyUrl)
  const isTargetHttps = target.protocol === "https:"
  const isProxyHttps = proxy.protocol === "https:"
  const proxyPort = Number(proxy.port) || (isProxyHttps ? 443 : 80)
  const targetPort = Number(target.port) || (isTargetHttps ? 443 : 80)
  const method = (opts.method || "GET").toUpperCase()
  const timeoutMs = Math.max(1000, Number(opts.timeoutMs) || 15_000)

  const proxyHeaders = {}
  if (proxy.username || proxy.password) {
    const auth = Buffer.from(
      `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
    ).toString("base64")
    proxyHeaders["Proxy-Authorization"] = `Basic ${auth}`
  }

  return await new Promise((resolve, reject) => {
    let settled = false
    let socketToCleanup = null
    let reqToAbort = null

    const finishErr = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      opts.signal?.removeEventListener("abort", onAbort)
      try {
        reqToAbort?.destroy()
      } catch {
        // ignore
      }
      try {
        socketToCleanup?.destroy()
      } catch {
        // ignore
      }
      reject(err)
    }

    const onAbort = () => {
      finishErr(Object.assign(new Error("Request aborted"), { name: "AbortError" }))
    }
    if (opts.signal?.aborted) {
      onAbort()
      return
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true })

    const timer = setTimeout(() => {
      finishErr(Object.assign(new Error(`Proxy request timed out after ${timeoutMs}ms`), { name: "TimeoutError" }))
    }, timeoutMs)

    const sendDirectHttp = (tunnelSocket) => {
      const headers = { ...(opts.headers || {}) }
      let payload = null
      if (opts.body !== undefined && opts.body !== null) {
        if (typeof opts.body === "string" || Buffer.isBuffer(opts.body)) {
          payload = opts.body
        } else {
          payload = JSON.stringify(opts.body)
          if (!headers["content-type"] && !headers["Content-Type"]) {
            headers["Content-Type"] = "application/json"
          }
        }
        if (!headers["content-length"] && !headers["Content-Length"]) {
          headers["Content-Length"] = String(Buffer.byteLength(payload))
        }
      }

      const transport = isTargetHttps ? https : http
      const reqOptions = {
        host: target.hostname,
        port: targetPort,
        path: `${target.pathname}${target.search}`,
        method,
        headers,
        createConnection: tunnelSocket ? () => tunnelSocket : undefined,
      }
      const req = transport.request(reqOptions, (res) => {
        const chunks = []
        res.on("data", (c) => chunks.push(c))
        res.on("end", () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          opts.signal?.removeEventListener("abort", onAbort)
          const text = Buffer.concat(chunks).toString("utf8")
          const status = res.statusCode || 0
          resolve({
            status,
            ok: status >= 200 && status < 300,
            headers: res.headers,
            text,
            json: parseJsonSafe(text),
          })
        })
        res.on("error", finishErr)
      })
      reqToAbort = req
      req.on("error", finishErr)
      if (payload !== null) req.write(payload)
      req.end()
    }

    // Establish HTTP CONNECT tunnel
    const proxyTransport = isProxyHttps ? https : http
    const connectReq = proxyTransport.request({
      host: proxy.hostname,
      port: proxyPort,
      method: "CONNECT",
      path: `${target.hostname}:${targetPort}`,
      headers: {
        Host: `${target.hostname}:${targetPort}`,
        ...proxyHeaders,
      },
    })
    reqToAbort = connectReq
    connectReq.on("connect", (res, rawSocket) => {
      socketToCleanup = rawSocket
      if (res.statusCode !== 200) {
        finishErr(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`))
        return
      }
      if (isTargetHttps) {
        const tlsSocket = tls.connect({
          socket: rawSocket,
          servername: target.hostname,
        })
        socketToCleanup = tlsSocket
        tlsSocket.once("secureConnect", () => sendDirectHttp(tlsSocket))
        tlsSocket.on("error", finishErr)
      } else {
        sendDirectHttp(rawSocket)
      }
    })
    connectReq.on("error", finishErr)
    connectReq.end()
  })
}

export async function requestJson(url, opts = {}) {
  const proxyUrl = String(opts.proxyUrl || "").trim()
  if (proxyUrl && /^https?:\/\//i.test(proxyUrl)) {
    return await requestViaHttpProxy(url, proxyUrl, opts)
  }

  const method = (opts.method || "GET").toUpperCase()
  const headers = { ...(opts.headers || {}) }
  let body
  if (opts.body !== undefined && opts.body !== null) {
    if (typeof opts.body === "string" || Buffer.isBuffer(opts.body)) {
      body = opts.body
    } else {
      body = JSON.stringify(opts.body)
      if (!headers["content-type"] && !headers["Content-Type"]) {
        headers["Content-Type"] = "application/json"
      }
    }
  }

  const signal = combineSignals(Math.max(1000, Number(opts.timeoutMs) || 15_000), opts.signal)
  const res = await fetch(url, {
    method,
    headers,
    body,
    signal,
  })
  const text = await res.text()
  const outHeaders = {}
  res.headers.forEach((v, k) => {
    outHeaders[k.toLowerCase()] = v
  })
  return {
    status: res.status,
    ok: res.ok,
    headers: outHeaders,
    text,
    json: parseJsonSafe(text),
  }
}
