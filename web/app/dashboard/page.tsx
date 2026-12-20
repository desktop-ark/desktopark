import { redirect } from "next/navigation";

// The Overview page is retired — Desktops is now the home view of the dashboard.
// Keep this route as a redirect so old links/bookmarks (and the /dashboard
// default landing) still resolve to the right place.
export default function DashboardHome() {
  redirect("/dashboard/desktops");
}
