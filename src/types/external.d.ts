declare module '@deepseek-ai/schemastery' {
  const schema: any
  export default schema
}
interface Window {
  __ModuleLoader__: {
    load(definition: { id: string; factory(require: (id: string) => any): void }): void
  }
}
