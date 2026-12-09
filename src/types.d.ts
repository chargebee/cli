declare module "*.md" {
  const content: string;
  export default content;
}

/** Shell completion scripts, imported as text (src/lib/completion/shells/). */
declare module "*.bash" {
  const content: string;
  export default content;
}
declare module "*.zsh" {
  const content: string;
  export default content;
}
declare module "*.fish" {
  const content: string;
  export default content;
}
declare module "*.ps1" {
  const content: string;
  export default content;
}
