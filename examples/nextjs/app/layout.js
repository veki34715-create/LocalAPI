import "./style.css";
export const metadata = {
  title: "LocalAPI • Chat demo",
  description: "A loopback-only LocalAPI streaming example",
};
export default function Layout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
