const words = new Intl.Segmenter('zh', { granularity: 'word' })

const filler =
  /^(我的|用户|什么|哪个|怎么|请问|之前|喜欢|记住|以前|现在|一下|偏好|回答|希望|忘掉|一般|请把|这个|那个|的是|是我|可以|请用|the|and|what|my|is|to|it|of|for|do|in)$/
export function terms(text: string) {
  const tokens = new Set<string>()
  let last = ''
  for (const { segment, isWordLike } of words.segment(text.normalize('NFKC').toLowerCase())) {
    // ICU sometimes splits a compound (e.g. 待办) into two single characters.
    const single = /^\p{Script=Han}$/u.test(segment)
    const word = single ? last + segment : segment
    if (isWordLike && word.length >= 2 && !filler.test(word)) tokens.add(word)
    last = single ? segment : ''
  }
  return tokens
}
