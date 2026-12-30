// A textual tool envelope is never a callable tool or a usable answer.
export function hasToolMarkup(text: string) {
  return /(?:<|&lt;)\s*\/?\s*[|｜]{1,2}\s*DSML\s*[|｜]{1,2}/i.test(text)
}
