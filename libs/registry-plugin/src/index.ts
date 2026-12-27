export {
  RegistryValidationError,
  moduleNamespaceConventions,
  registryOutputPaths,
  isBindingOutput,
  readApplicationIndex,
  readDomainIndex,
  syncRegistries,
  templateOutputPaths,
  templateSourcePaths,
  validatePlannedSlice,
} from './generate.ts'
export { verlumaRegistryPlugin } from './vite-plugin.ts'
export { resolveActiveModules } from './resolve-modules.ts'
