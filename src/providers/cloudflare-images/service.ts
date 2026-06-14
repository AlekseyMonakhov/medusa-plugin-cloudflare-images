import type { FileTypes, Logger } from "@medusajs/framework/types"
import { AbstractFileProviderService, MedusaError } from "@medusajs/framework/utils"
import { randomUUID } from "node:crypto"
import { PassThrough, Readable } from "node:stream"

type InjectedDependencies = {
  logger: Logger
}

type CloudflareImagesBaseOptions = {
  account_id: string
  api_token: string
  variant?: string
  prefix?: string
}

type CloudflareImagesDeliveryOptions =
  | {
      account_hash: string
      delivery_url?: string
    }
  | {
      account_hash?: string
      delivery_url: string
    }

type CloudflareImagesFileProviderOptions =
  CloudflareImagesBaseOptions & CloudflareImagesDeliveryOptions

type PartialCloudflareImagesFileProviderOptions = Partial<
  CloudflareImagesBaseOptions & {
    account_hash: string
    delivery_url: string
  }
>

type NormalizedCloudflareImagesFileProviderOptions = {
  account_id: string
  api_token: string
  account_hash?: string
  delivery_url?: string
  variant: string
  prefix: string
}

type CloudflareImagesError = {
  code?: number
  message?: string
}

type CloudflareImagesResponse<T> = {
  result: T
  success: boolean
  errors?: CloudflareImagesError[]
  messages?: unknown[]
}

type CloudflareImageResult = {
  id: string
  filename?: string
  variants?: string[]
}

type CloudflareDirectUploadResult = {
  id: string
  uploadURL: string
}

type UploadBufferInput = {
  content: Buffer
  filename: string
  mimeType: string
  fileKey?: string
}

class CloudflareImagesFileProviderService extends AbstractFileProviderService {
  static identifier = "cloudflare-images"

  protected readonly logger_: Logger
  protected readonly options_: NormalizedCloudflareImagesFileProviderOptions

  constructor({ logger }: InjectedDependencies, options: CloudflareImagesFileProviderOptions) {
    super()

    this.logger_ = logger
    this.options_ = {
      account_id: options.account_id,
      api_token: options.api_token,
      account_hash: options.account_hash,
      delivery_url: options.delivery_url?.replace(/\/$/, ""),
      variant: options.variant || "public",
      prefix: this.normalizePrefix(options.prefix),
    }
  }

  static validateOptions(options: PartialCloudflareImagesFileProviderOptions): void {
    if (!options.account_id) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "Cloudflare Images provider requires account_id"
      )
    }

    if (!options.api_token) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "Cloudflare Images provider requires api_token"
      )
    }

    if (!options.account_hash && !options.delivery_url) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "Cloudflare Images provider requires account_hash or delivery_url"
      )
    }
  }

  async upload(
    file: FileTypes.ProviderUploadFileDTO
  ): Promise<FileTypes.ProviderFileResultDTO> {
    if (!file?.filename) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "No filename provided")
    }

    if (!file.content) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "No file content provided")
    }

    const content = Buffer.from(file.content, "base64")
    const result = await this.uploadBuffer({
      content,
      filename: file.filename,
      mimeType: file.mimeType,
      fileKey: this.createCustomFileKey(),
    })

    return {
      key: result.id,
      url: this.getDeliveryUrl(result.id),
    }
  }

  async getUploadStream(
    fileData: FileTypes.ProviderUploadStreamDTO
  ): Promise<{
    writeStream: PassThrough
    promise: Promise<FileTypes.ProviderFileResultDTO>
    url: string
    fileKey: string
  }> {
    if (!fileData?.filename) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "No filename provided")
    }

    const fileKey = this.createCustomFileKey()

    if (!fileKey) {
      throw new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        "Cloudflare Images upload streams require the prefix option so the file key can be known before upload"
      )
    }

    const writeStream = new PassThrough()
    const url = this.getDeliveryUrl(fileKey)
    const promise = this.streamToBuffer(writeStream)
      .then((content) =>
        this.uploadBuffer({
          content,
          filename: fileData.filename,
          mimeType: fileData.mimeType,
          fileKey,
        })
      )
      .then((result) => ({
        key: result.id,
        url: this.getDeliveryUrl(result.id),
      }))

    return {
      writeStream,
      promise,
      url,
      fileKey,
    }
  }

  async delete(
    files: FileTypes.ProviderDeleteFileDTO | FileTypes.ProviderDeleteFileDTO[]
  ): Promise<void> {
    const fileArray = Array.isArray(files) ? files : [files]

    await Promise.all(
      fileArray.map(async (file) => {
        if (!file?.fileKey) {
          return
        }

        const response = await fetch(this.imageEndpoint(file.fileKey), {
          method: "DELETE",
          headers: this.authHeaders(),
        })

        if (response.status === 404) {
          this.logger_.warn(`Cloudflare image ${file.fileKey} was already deleted`)
          return
        }

        await this.parseCloudflareResponse<unknown>(
          response,
          `delete Cloudflare image ${file.fileKey}`
        )
      })
    )
  }

  async getPresignedDownloadUrl(
    fileData: FileTypes.ProviderGetFileDTO
  ): Promise<string> {
    if (!fileData?.fileKey) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "No fileKey provided")
    }

    return this.getDeliveryUrl(fileData.fileKey)
  }

  async getPresignedUploadUrl(
    fileData: FileTypes.ProviderGetPresignedUploadUrlDTO
  ): Promise<FileTypes.ProviderFileResultDTO> {
    if (!fileData?.filename) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "No filename provided")
    }

    const fileKey = this.createCustomFileKey()
    const formData = new FormData()
    formData.append("requireSignedURLs", "false")

    if (fileKey) {
      formData.append("id", fileKey)
    }

    if (fileData.expiresIn) {
      formData.append("expiry", this.getExpiry(fileData.expiresIn))
    }

    const response = await fetch(this.directUploadEndpoint(), {
      method: "POST",
      headers: this.authHeaders(),
      body: formData,
    })

    const result = await this.parseCloudflareResponse<CloudflareDirectUploadResult>(
      response,
      "create Cloudflare direct upload URL"
    )

    return {
      key: result.id,
      url: result.uploadURL,
    }
  }

  async getDownloadStream(fileData: FileTypes.ProviderGetFileDTO): Promise<Readable> {
    const buffer = await this.getAsBuffer(fileData)

    return Readable.from(buffer)
  }

  async getAsBuffer(fileData: FileTypes.ProviderGetFileDTO): Promise<Buffer> {
    if (!fileData?.fileKey) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "No fileKey provided")
    }

    const response = await fetch(this.getDeliveryUrl(fileData.fileKey))

    if (!response.ok) {
      throw new MedusaError(
        MedusaError.Types.UNEXPECTED_STATE,
        `Failed to fetch Cloudflare image ${fileData.fileKey}: ${response.status} ${response.statusText}`
      )
    }

    return Buffer.from(await response.arrayBuffer())
  }

  protected async uploadBuffer(input: UploadBufferInput): Promise<CloudflareImageResult> {
    const formData = new FormData()
    const blob = new Blob([new Uint8Array(input.content)], { type: input.mimeType })

    formData.append("file", blob, input.filename)
    formData.append("requireSignedURLs", "false")

    if (input.fileKey) {
      formData.append("id", input.fileKey)
    }

    formData.append(
      "metadata",
      JSON.stringify({
        original_filename: input.filename,
        source: "medusa",
      })
    )

    const response = await fetch(this.imagesEndpoint(), {
      method: "POST",
      headers: this.authHeaders(),
      body: formData,
    })

    return await this.parseCloudflareResponse<CloudflareImageResult>(
      response,
      "upload Cloudflare image"
    )
  }

  protected async parseCloudflareResponse<T>(
    response: Response,
    action: string
  ): Promise<T> {
    const body = await response.text()
    let payload: CloudflareImagesResponse<T> | undefined

    try {
      payload = body ? (JSON.parse(body) as CloudflareImagesResponse<T>) : undefined
    } catch {
      throw new MedusaError(
        MedusaError.Types.UNEXPECTED_STATE,
        `Cloudflare Images failed to ${action}: invalid JSON response (${response.status})`
      )
    }

    if (!response.ok || !payload?.success) {
      const details = this.formatCloudflareErrors(payload?.errors) || body

      throw new MedusaError(
        MedusaError.Types.UNEXPECTED_STATE,
        `Cloudflare Images failed to ${action}: ${response.status} ${details}`
      )
    }

    return payload.result
  }

  protected async streamToBuffer(stream: Readable): Promise<Buffer> {
    const chunks: Buffer[] = []

    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }

    return Buffer.concat(chunks)
  }

  protected createCustomFileKey(): string | undefined {
    if (!this.options_.prefix) {
      return undefined
    }

    return `${this.options_.prefix}${randomUUID()}`
  }

  protected getDeliveryUrl(fileKey: string): string {
    const encodedKey = fileKey.split("/").map(encodeURIComponent).join("/")
    const baseUrl =
      this.options_.delivery_url ||
      `https://imagedelivery.net/${this.options_.account_hash}`

    return `${baseUrl}/${encodedKey}/${this.options_.variant}`
  }

  protected getExpiry(expiresIn: number): string {
    const minSeconds = 2 * 60
    const maxSeconds = 6 * 60 * 60
    const seconds = Math.min(Math.max(expiresIn, minSeconds), maxSeconds)

    return new Date(Date.now() + seconds * 1000).toISOString()
  }

  protected normalizePrefix(prefix?: string): string {
    if (!prefix) {
      return ""
    }

    return prefix.endsWith("/") ? prefix : `${prefix}/`
  }

  protected formatCloudflareErrors(errors?: CloudflareImagesError[]): string {
    if (!errors?.length) {
      return ""
    }

    return errors
      .map((error) =>
        [error.code, error.message].filter((part) => part !== undefined).join(": ")
      )
      .join("; ")
  }

  protected imagesEndpoint(): string {
    return `https://api.cloudflare.com/client/v4/accounts/${this.options_.account_id}/images/v1`
  }

  protected directUploadEndpoint(): string {
    return `https://api.cloudflare.com/client/v4/accounts/${this.options_.account_id}/images/v2/direct_upload`
  }

  protected imageEndpoint(fileKey: string): string {
    return `${this.imagesEndpoint()}/${encodeURIComponent(fileKey)}`
  }

  protected authHeaders(): HeadersInit {
    return {
      Authorization: `Bearer ${this.options_.api_token}`,
    }
  }
}

export default CloudflareImagesFileProviderService
