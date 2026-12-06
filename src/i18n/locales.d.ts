declare module "virtual:nubo-locales" {
  type Plural = Partial<Record<Intl.LDMLPluralRule, string>>;
  type Catalog = Record<string, string | Plural>;
  export const loaders: Record<string, (() => Promise<{ default: Catalog }>) | undefined>;
  export const englishPlurals: Record<string, Plural | undefined>;
}
