import { redirect } from "next/navigation";

// The cluster view is now the "Cluster" tab inside the Desktops page.
// Keep this route as a redirect so old links/bookmarks still resolve.
export default function ClusterRedirect() {
  redirect("/dashboard/desktops");
}
