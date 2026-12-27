"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Flame, Trophy, TrendingUp, LayoutGrid, Plus, Mail, LogOut } from "lucide-react";
import { WalletButton } from "./WalletButton";
import { useWallet } from "@solana/wallet-adapter-react";
import { Fragment, useState } from "react";
import { PostMemeModal } from "./PostMemeModal";
import { EmailAuthModal } from "./EmailAuthModal";
import { useAppStore } from "@/lib/store";
import { signOut } from "@/lib/session";
import { useSolanaConfig } from "./WalletProvider";

function parseTokenSub(token: string): string | null {
  try {
    const payload = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return payload.sub ?? null;
  } catch { return null; }
}

const NAV = [
  { href: "/", label: "Today", icon: Flame },
  { href: "/browse", label: "Browse", icon: LayoutGrid },
  { href: "/leaderboard", label: "Leaderboard", icon: Trophy },
  { href: "/trending", label: "Trending", icon: TrendingUp },
];

export function Navbar() {
  const pathname = usePathname();
  const { network } = useSolanaConfig();
  const { publicKey } = useWallet();
  const { cognitoToken, authMethod, authEmail, addToast } = useAppStore();
  const userId = cognitoToken ? parseTokenSub(cognitoToken) : null;
  const [postOpen, setPostOpen] = useState(false);
  const [emailAuthOpen, setEmailAuthOpen] = useState(false);

  const handleEmailSignOut = async () => {
    await signOut();
    addToast("Signed out.", "success");
  };

  return (
    <>
      <nav className="sticky top-0 z-40 bg-bg/80 backdrop-blur-xl border-b border-border">
        <div className="max-w-6xl mx-auto px-4 flex items-center justify-between h-16">
          {/* Logo */}
          <Link href="/" className="flex items-center gap-2.5 group">
            <div className="w-8 h-8 bg-hero-gradient rounded-xl flex items-center justify-center text-lg font-black">
              🔥
            </div>
            <span className="font-black text-white text-lg tracking-tight">
              Meme<span className="text-accent-light">Day</span>
            </span>
          </Link>
          {network === "devnet" && (
            <span
              className="hidden sm:inline-flex items-center text-[10px] font-semibold uppercase tracking-wide text-yellow-400 bg-yellow-900/20 border border-yellow-700/40 px-2 py-0.5 rounded-full"
              title="Running on Solana devnet — test network, not real funds"
            >
              Devnet · test network
            </span>
          )}

          {/* Nav links */}
          <div className="hidden md:flex items-center gap-1">
            {NAV.map(({ href, label, icon: Icon }) => (
              <Link
                key={href}
                href={href}
                className={`flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm font-medium transition-all ${
                  pathname === href
                    ? "bg-accent/20 text-accent-light"
                    : "text-gray-400 hover:text-white hover:bg-white/5"
                }`}
              >
                <Icon size={15} />
                {label}
              </Link>
            ))}
          </div>

          {/* Right side */}
          <div className="flex items-center gap-3">
            {cognitoToken && (
              <button
                onClick={() => setPostOpen(true)}
                className="hidden sm:flex items-center gap-1.5 bg-accent hover:bg-accent-light text-white px-3 py-2 rounded-xl font-semibold text-sm transition-all hover:scale-105 active:scale-95"
              >
                <Plus size={15} />
                Post Meme
              </button>
            )}
            {authMethod === "email" ? (
              // Email session: show who's signed in + sign-out, no wallet button
              <div className="flex items-center gap-2">
                <Link
                  href={userId ? `/creator/${userId}` : "#"}
                  className="text-xs text-purple-300 bg-purple-900/30 px-3 py-1.5 rounded-full border border-purple-700/50 max-w-[160px] truncate hover:text-white transition-colors"
                >
                  {authEmail}
                </Link>
                <button
                  onClick={handleEmailSignOut}
                  className="text-gray-400 hover:text-red-400 transition-colors p-1.5 rounded-lg hover:bg-red-900/20"
                  title="Sign out"
                >
                  <LogOut size={16} />
                </button>
              </div>
            ) : (
              <>
                {!cognitoToken && (
                  <button
                    onClick={() => setEmailAuthOpen(true)}
                    className="flex items-center gap-2 text-gray-300 hover:text-white border border-border hover:border-accent px-3 py-2 rounded-xl font-semibold text-sm transition-all"
                  >
                    <Mail size={15} />
                    Sign in
                  </button>
                )}
                <WalletButton userId={userId} />
              </>
            )}
          </div>
        </div>

        {/* Mobile nav */}
        <div className="md:hidden flex border-t border-border">
          {NAV.map(({ href, label, icon: Icon }, i) => (
            <Fragment key={href}>
              {/* The header has no room for the Post button on phones, so it lives here below sm, where the header button is hidden. */}
              {i === 2 && cognitoToken && (
                <button
                  onClick={() => setPostOpen(true)}
                  className="sm:hidden flex-1 flex flex-col items-center gap-0.5 py-2 text-xs font-semibold text-accent-light transition-colors"
                >
                  <Plus size={18} />
                  Post
                </button>
              )}
              <Link
                href={href}
                className={`flex-1 flex flex-col items-center gap-0.5 py-2 text-xs transition-colors ${
                  pathname === href ? "text-accent-light" : "text-gray-500"
                }`}
              >
                <Icon size={18} />
                {label}
              </Link>
            </Fragment>
          ))}
        </div>
      </nav>

      {postOpen && <PostMemeModal onClose={() => setPostOpen(false)} />}
      {emailAuthOpen && <EmailAuthModal onClose={() => setEmailAuthOpen(false)} />}
    </>
  );
}
