/**
 * 공개 화면용 이름 마스킹 — 2번째 글자를 `*`로 가린다.
 * 홍길동 → 홍*동, 김철 → 김*, 남궁민수 → 남*민수, John → J*hn
 * 코드포인트 단위로 나눠 이모지 등 서로게이트 문자가 깨지지 않게 한다.
 * 1글자 이하는 가릴 글자가 없으므로 그대로 반환한다.
 */
export function maskName(name: string): string {
  const chars = Array.from(name.trim())
  if (chars.length < 2) return name.trim()
  chars[1] = '*'
  return chars.join('')
}
