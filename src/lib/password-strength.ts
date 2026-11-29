export type PasswordStrengthRating = "fair" | "good" | "strong" | "weak"

export interface PasswordStrength {
  level: 0 | 1 | 2 | 3 | 4
  rating: PasswordStrengthRating
}

export function getPasswordStrength(password: string): PasswordStrength {
  if (!password) return { level: 0, rating: "weak" }

  const hasMixedCase = /[a-z]/.test(password) && /[A-Z]/.test(password)
  const hasDigit = /\d/.test(password)
  const hasSymbol = /[^A-Za-z0-9]/.test(password)

  if (password.length >= 12 && hasMixedCase && hasDigit && hasSymbol) {
    return { level: 4, rating: "strong" }
  }
  if (password.length >= 10 && hasMixedCase && hasDigit) {
    return { level: 3, rating: "good" }
  }
  if (password.length >= 10) return { level: 2, rating: "fair" }
  return { level: 1, rating: "weak" }
}
