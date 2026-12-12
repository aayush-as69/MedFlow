import "./globals.css";
import Providers from "../components/providers";

export const metadata = {
  title: "MedFlow — Hospital Operations Command Center",
  description: "Verified multi-agent hospital operations coordination (synthetic demo data).",
};

const themeScript = `try{var t=localStorage.getItem('medflow-theme');if(t==='dark'||(!t&&window.matchMedia('(prefers-color-scheme: dark)').matches))document.documentElement.classList.add('dark')}catch(e){}`;

export default function RootLayout({ children }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
