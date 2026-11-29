import { emailOTPClient } from "better-auth/client/plugins"
import { createAuthClient } from "better-auth/react"

export const authClient = createAuthClient({
  basePath: "/auth",
  baseURL:
    typeof window === "undefined"
      ? "http://localhost:3000"
      : window.location.origin,
  plugins: [emailOTPClient()],
})

export const {
  changePassword,
  signIn,
  signOut,
  signUp,
  updateUser,
  useSession,
} = authClient
