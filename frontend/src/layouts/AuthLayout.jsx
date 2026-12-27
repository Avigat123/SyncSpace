import { Link, Outlet } from "react-router-dom";
import useTheme from "../hooks/useTheme";
import SyncSpaceLogo from "../components/layout/SyncSpaceLogo";

function AuthLayout() {
  const { isDark, toggleTheme } = useTheme();

  return (
    <div className="min-h-screen w-full bg-surface text-on-surface font-sans antialiased flex flex-col">
      {/* Top Bar matching Header.jsx */}
      <header className="h-16 w-full bg-surface-bright/90 backdrop-blur-md border-b border-[#E8E8E5]">
        <div className="h-16 w-full max-w-[1240px] mx-auto px-4 sm:px-space-xl flex items-center justify-between">
          <Link
            to="/login"
            className="flex items-center gap-2.5 text-on-surface hover:opacity-90 transition-opacity"
          >
            <SyncSpaceLogo />
            <span className="font-headline-sm text-headline-sm font-bold tracking-tight">
              SyncSpace
            </span>
          </Link>

          <button
            type="button"
            onClick={toggleTheme}
            className="p-1.5 rounded-lg text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high transition-colors cursor-pointer"
            title={isDark ? "Switch to light theme" : "Switch to dark theme"}
            aria-label="Toggle dark mode"
          >
            <span className="material-symbols-outlined text-[20px]">
              {isDark ? "light_mode" : "dark_mode"}
            </span>
          </button>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 w-full flex flex-col items-center justify-center px-4 sm:px-6 py-10 sm:py-14">
        <Outlet />
      </main>

      {/* Quiet Footer */}
      <footer className="w-full py-5 px-4 text-center">
        <p className="font-body-sm text-body-sm text-outline">
          SyncSpace &middot; Real-time editing, version history, and shared permissions
        </p>
      </footer>
    </div>
  );
}

export default AuthLayout;
