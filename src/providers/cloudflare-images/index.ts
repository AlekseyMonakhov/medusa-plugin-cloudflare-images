import { ModuleProvider, Modules } from "@medusajs/framework/utils"

import CloudflareImagesFileProviderService from "./service"

export default ModuleProvider(Modules.FILE, {
  services: [CloudflareImagesFileProviderService],
})
