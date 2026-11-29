import { describe, expect, test } from "vitest"
import {
  passwordResetEmailCopy,
  verificationEmailCopy,
} from "./verification-email"

describe("verification email copy", () => {
  test("uses the requested locale and interpolates the OTP", () => {
    expect(verificationEmailCopy("en", "123456")).toEqual({
      html: "<p>Your Cinzel verification code is 123456. It expires in 5 minutes.</p>",
      subject: "Your Cinzel verification code",
      text: "Your Cinzel verification code is 123456. It expires in 5 minutes.",
    })
    expect(verificationEmailCopy("pt-BR", "654321")).toEqual({
      html: "<p>Seu código de verificação do Cinzel é 654321. Ele expira em 5 minutos.</p>",
      subject: "Seu código de verificação do Cinzel",
      text: "Seu código de verificação do Cinzel é 654321. Ele expira em 5 minutos.",
    })
  })

  test("escapes the OTP in the html body", () => {
    const copy = verificationEmailCopy("en", "<b>123456</b>")
    expect(copy.html).toContain("&lt;b&gt;123456&lt;/b&gt;")
    expect(copy.html).not.toContain("<b>123456</b>")
  })
})

describe("password reset email copy", () => {
  test("uses the reset subject and interpolates the OTP", () => {
    expect(passwordResetEmailCopy("en", "123456")).toEqual({
      html: "<p>Your Cinzel password reset code is 123456. It expires in 5 minutes.</p>",
      subject: "Reset your Cinzel password",
      text: "Your Cinzel password reset code is 123456. It expires in 5 minutes.",
    })
    expect(passwordResetEmailCopy("pt-BR", "654321")).toEqual({
      html: "<p>Seu código de redefinição de senha do Cinzel é 654321. Ele expira em 5 minutos.</p>",
      subject: "Redefina sua senha do Cinzel",
      text: "Seu código de redefinição de senha do Cinzel é 654321. Ele expira em 5 minutos.",
    })
  })
})
