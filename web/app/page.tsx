import { redirect } from "next/navigation";

// No marketing site in the self-hosted build: the root goes straight to the app
// (middleware sends signed-out visitors on to /auth/signin).
export default function Home() {
  redirect("/dashboard/desktops");
}
