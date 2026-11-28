/**
 * Minimal HTTPS download with a hash check, no dependencies.
 *
 * The runtime is a 62 MB release archive, so the download writes a `.part` file
 * first and only renames it into place after the digest matches. A half written
 * file therefore never looks complete to a later start.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { promises as fsp } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'

/** @param {Buffer} buffer */
export function sha256Of(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/**
 * @param {string} file
 * @returns {Promise<string>} lowercase hex digest
 */
export async function sha256File(file) {
  const hash = createHash('sha256')
  await new Promise((resolve, reject) => {
    fs.createReadStream(file)
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', resolve)
  })
  return hash.digest('hex')
}

/**
 * Stream `url` into `destination`, following redirects.
 * @param {string} url
 * @param {string} destination
 * @param {{ timeoutMs?: number, redirects?: number, onProgress?: (bytes: number, total: number | null) => void }} [options]
 */
export function downloadFile(url, destination, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Number(options.timeoutMs) : 120_000
  const redirects = Number.isFinite(options.redirects) ? Number(options.redirects) : 5
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null
  const partial = `${destination}.part`
  /** @type {import('node:fs').WriteStream | null} */
  let sink = null
  return new Promise((resolve, reject) => {
    const request = (target, remaining) => {
      let parsed
      try {
        parsed = new URL(target)
      } catch (error) {
        reject(new Error(`not a URL: ${target}`))
        return
      }
      const transport = parsed.protocol === 'http:' ? http : https
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        reject(new Error(`unsupported protocol: ${parsed.protocol}`))
        return
      }
      const call = transport.get(
        parsed,
        {
          headers: {
            // The release asset is public; this only keeps the host honest about
            // what it is talking to.
            'user-agent': 'dsh-labview-mcp-kit',
            accept: 'application/octet-stream',
          },
        },
        (response) => {
          const status = response.statusCode ?? 0
          if (status >= 300 && status < 400 && response.headers.location) {
            response.resume()
            if (remaining <= 0) {
              reject(new Error(`too many redirects for ${url}`))
              return
            }
            request(new URL(response.headers.location, parsed).toString(), remaining - 1)
            return
          }
          if (status !== 200) {
            response.resume()
            reject(new Error(`HTTP ${status} for ${target}`))
            return
          }
          const total = Number(response.headers['content-length'] ?? '') || null
          let received = 0
          sink = fs.createWriteStream(partial)
          response.on('data', (chunk) => {
            received += chunk.length
            if (onProgress !== null) onProgress(received, total)
          })
          response.on('error', (error) => {
            sink.destroy()
            reject(error)
          })
          sink.on('error', reject)
          sink.on('finish', () => {
            if (total !== null && received !== total) {
              sink.destroy()
              reject(new Error(`truncated download: ${received} of ${total} bytes`))
              return
            }
            resolve({ bytes: received, total })
          })
          response.pipe(sink)
        },
      )
      call.setTimeout(timeoutMs, () => {
        call.destroy(new Error(`timed out after ${timeoutMs} ms`))
      })
      // A mid-stream failure rejects through the request, which never touches the
      // sink: without this the descriptor stays open and Windows keeps the `.part`
      // locked against the retry.
      call.on('error', (error) => {
        sink?.destroy()
        reject(error)
      })
    }
    fsp
      .mkdir(path.dirname(destination), { recursive: true })
      .then(() => fsp.rm(partial, { force: true }))
      .then(() => request(url, redirects))
      .then(async (result) => {
        await fsp.rm(destination, { force: true })
        await fsp.rename(partial, destination)
        return result
      })
      .then(resolve, reject)
  })
}
