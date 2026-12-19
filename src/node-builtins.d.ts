// Minimal Node.js built-in typings for zero-dependency Orca plugins checked via `.orca/types/tsconfig.json`.
declare const process: {
  readonly argv: string[]
  readonly platform: string
}

interface Buffer extends Uint8Array {
  toString(encoding?: string, start?: number, end?: number): string
}

interface BufferConstructor {
  from(value: string, encoding?: string): Buffer
  from(value: ArrayLike<number> | ArrayBufferLike): Buffer
  concat(list: readonly Uint8Array[], totalLength?: number): Buffer
  alloc(size: number, fill?: number): Buffer
  byteLength(value: string, encoding?: string): number
  isBuffer(value: unknown): value is Buffer
}

declare const Buffer: BufferConstructor

declare module 'node:fs/promises' {
  export interface StatsLike {
    readonly size: number
    isFile(): boolean
    isSymbolicLink(): boolean
  }
  export function lstat(path: string): Promise<StatsLike>
  export function readFile(path: string): Promise<Buffer>
  export function readFile(path: string, encoding: 'utf8'): Promise<string>
  export function readdir(path: string): Promise<string[]>
  export function mkdtemp(prefix: string): Promise<string>
  export function mkdir(path: string, options?: { recursive?: boolean }): Promise<string | undefined>
  export function writeFile(path: string, data: string | Uint8Array, encoding?: string): Promise<void>
  export function rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>
  export function symlink(target: string, path: string, type?: string): Promise<void>
}

declare module 'node:path' {
  export function join(...paths: string[]): string
  export function resolve(...paths: string[]): string
  export function dirname(path: string): string
  export function basename(path: string, suffix?: string): string
  const pathDefault: {
    join: typeof join
    resolve: typeof resolve
    dirname: typeof dirname
    basename: typeof basename
  }
  export default pathDefault
}

declare module 'node:crypto' {
  export function randomBytes(size: number): Buffer
  export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean
  const cryptoDefault: {
    randomBytes: typeof randomBytes
    timingSafeEqual: typeof timingSafeEqual
  }
  export default cryptoDefault
}

declare module 'node:http' {
  export interface IncomingMessage {
    readonly method?: string
    readonly url?: string
    readonly headers: Record<string, string | string[] | undefined>
    on(event: 'data', listener: (chunk: Buffer | string) => void): this
    on(event: 'end', listener: () => void): this
    on(event: 'error', listener: (err: Error) => void): this
    destroy(error?: Error): void
  }
  export interface ServerResponse {
    statusCode: number
    setHeader(name: string, value: string): this
    end(data?: string | Uint8Array): this
  }
  export interface AddressInfo {
    readonly address: string
    readonly family: string
    readonly port: number
  }
  export interface Server {
    listen(port: number, host: string, listeningListener?: () => void): this
    address(): AddressInfo | string | null
    close(callback?: (err?: Error) => void): this
    closeAllConnections?(): void
    unref?(): this
    on(event: 'error', listener: (err: Error) => void): this
    once(event: 'error', listener: (err: Error) => void): this
    removeListener(event: 'error', listener: (err: Error) => void): this
  }
  export function createServer(
    requestListener: (req: IncomingMessage, res: ServerResponse) => void
  ): Server
  const httpDefault: {
    createServer: typeof createServer
  }
  export default httpDefault
}

declare module 'node:os' {
  export function tmpdir(): string
  const osDefault: {
    tmpdir: typeof tmpdir
  }
  export default osDefault
}

declare module 'node:dns/promises' {
  export interface LookupAddress {
    readonly address: string
    readonly family: number
  }
  export function lookup(
    hostname: string,
    options: { all: true; verbatim?: boolean }
  ): Promise<LookupAddress[]>
}

declare module 'node:https' {
  export type LookupCallback = (
    err: Error | null,
    address: string | { address: string; family: number }[],
    family?: number
  ) => void
  export interface RequestOptions {
    hostname?: string
    port?: number
    path?: string
    method?: string
    agent?: false
    servername?: string
    signal?: AbortSignal
    headers?: Record<string, string>
    lookup?: (
      hostname: string,
      options: { all?: boolean } | number | undefined,
      callback: LookupCallback
    ) => void
  }
  export interface IncomingMessage extends AsyncIterable<Buffer> {
    readonly statusCode?: number
    readonly headers: Record<string, string | string[] | undefined>
    destroy(error?: Error): void
  }
  export interface ClientRequest {
    on(event: 'error', listener: (err: Error) => void): this
    end(): void
    destroy(error?: Error): void
  }
  export function request(
    options: RequestOptions,
    callback?: (res: IncomingMessage) => void
  ): ClientRequest
}

declare module 'node:net' {
  export interface Socket {
    readonly remoteAddress?: string
    on(event: 'connect', listener: () => void): this
    on(event: 'error', listener: (err: Error) => void): this
    end(): void
    destroy(): void
  }
  export interface Server {
    listen(port: number, host: string, listeningListener?: () => void): this
    address(): { address: string; family: string; port: number } | string | null
    close(callback?: (err?: Error) => void): this
  }
  export function createServer(connectionListener: (socket: Socket) => void): Server
  export function connect(options: {
    host: string
    port: number
    lookup?: (
      hostname: string,
      options: { all?: boolean } | number | undefined,
      callback: (
        err: Error | null,
        address: string | { address: string; family: number }[],
        family?: number
      ) => void
    ) => void
  }): Socket
}
