"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useWallet } from "@solana/wallet-adapter-react";
import { X, Upload, Zap, Loader2 } from "lucide-react";
import { useAppStore } from "@/lib/store";
import { getAccessToken } from "@/lib/session";
import { createMintUmi, mintMemeNft, prefundStorage } from "@/lib/nft";
import { EVENTS, track } from "@/lib/analytics";
import { useSolanaConfig } from "@/components/WalletProvider";
import { BagsLaunchClaim } from "@/components/BagsLaunchClaim";
import { MintNftButton, MINT_STEP_LABELS } from "@/components/MintNftButton";
import { useDialogDismiss } from "@/lib/useDialogDismiss";
import { postOutcome } from "@/lib/post-outcome";
import { FEED_REFRESH_DELAYS_MS } from "@/lib/feed-refresh";
import type { MintStatus } from "@/lib/types";

interface Props {
  onClose: () => void;
}

export function PostMemeModal({ onClose }: Props) {
  const router = useRouter();
  const { rpcUrl, enabled, disabledMessage, network, storageProvider, royaltyBasisPoints } =
    useSolanaConfig();
  const wallet = useWallet();
  const { publicKey, signMessage } = wallet;
  const { cognitoToken, authMethod, addToast } = useAppStore();

  const [caption, setCaption] = useState("");
  const [isNFT, setIsNFT] = useState(false);
  const [nftPrice, setNftPrice] = useState("0.01");
  const [selectedImage, setSelectedImage] = useState<File | null>(null);
  const [imagePreviewUrl, setImagePreviewUrl] = useState("");
  const [loading, setLoading] = useState(false);
  const [step, setStep] = useState<"form" | "uploading" | "validating" | "linking" | "minting" | "posting">("form");
  const [mintStatus, setMintStatus] = useState<MintStatus | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [postedMeme, setPostedMeme] = useState<{
    memeId: string;
    imageUrl: string;
    caption: string;
    minted: boolean;
    mintError: string | null;
    listingPrice?: number;
  } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Holds user input, so backdrop click never dismisses it (KAN-74) — X only.
  // Listeners are detached while posting: the flow keeps running after the
  // modal unmounts (uploads, wallet prompts, the mint), so an Escape press
  // mid-mint left the user approving transactions for a dialog that was gone.
  useDialogDismiss({ onClose, closeOnBackdrop: false, enabled: !loading });

  useEffect(() => {
    if (!selectedImage) { setImagePreviewUrl(""); return; }
    const objectUrl = URL.createObjectURL(selectedImage);
    setImagePreviewUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [selectedImage]);

  const handleFile = async (file: File | null) => {
    if (!file) return;
    const validTypes = ["image/png", "image/jpeg"];
    if (!validTypes.includes(file.type)) {
      addToast("Please upload a PNG or JPG image.", "error");
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      addToast("Image is too large. Maximum size is 10MB.", "error");
      return;
    }
    // Copy the bytes now: Android can hand over a file whose source changes
    // before it is sent, and Chrome then aborts the upload.
    try {
      const bytes = await file.arrayBuffer();
      setSelectedImage(new File([bytes], file.name, { type: file.type }));
    } catch {
      addToast("Could not read this picture. Please choose it again.", "error");
    }
  };

  const handleFileSelect = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const input = event.target;
    await handleFile(input.files?.[0] ?? null);
    input.value = "";
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    handleFile(e.dataTransfer.files?.[0] ?? null);
  };

  // Every authed call goes through this rather than reading cognitoToken
  // directly: the posting flow spans minting and Bags calls, so the token can
  // expire partway through and needs renewing between steps.
  const requireToken = async (): Promise<string> => {
    const token = await getAccessToken();
    if (!token) throw new Error("Session expired — sign in again");
    return token;
  };

  const uploadImage = async (
    file: File,
    caption: string
  ): Promise<{ pendingId: string; imageUrl: string }> => {
    const ext = file.name.split(".").pop() ?? "jpg";
    const urlRes = await fetch(
      `/api/upload-url?ext=${ext}&caption=${encodeURIComponent(caption)}`,
      { headers: { Authorization: `Bearer ${await requireToken()}` } }
    );
    if (!urlRes.ok) {
      throw new Error(
        urlRes.status === 429
          ? "Slow down — too many uploads"
          : urlRes.status === 401
            ? "Session expired — sign in again"
            : "Failed to get upload URL"
      );
    }
    const { presignedUrl, pendingId, imageUrl } = await urlRes.json();
    const putRes = await fetch(presignedUrl, {
      method: "PUT",
      body: file,
      headers: { "Content-Type": file.type },
    });
    if (!putRes.ok) throw new Error("Image upload failed");
    return { pendingId, imageUrl };
  };

  // S3Handler validates the upload, then ModerationHandler screens it; only a
  // clean screen marks the pending record active. Poll until active or
  // rejected — the meme can't be finalized or minted until then.
  const waitForValidation = async (pendingId: string): Promise<void> => {
    for (let attempt = 0; attempt < 26; attempt++) {
      const res = await fetch(`/api/upload-status/${pendingId}`, {
        headers: { Authorization: `Bearer ${await requireToken()}` },
      });
      if (!res.ok) throw new Error("Failed to check upload status");
      const { status, reason } = await res.json();
      if (status === "active") return;
      if (status === "rejected") {
        throw new Error(reason ? `Upload rejected: ${reason}` : "Upload rejected");
      }
      // Tight at first: the Lambda usually answers within a second or two, and
      // a fixed 1.5s poll spent most of its time waiting on an answer that was
      // already there. Backs off so a slow validation + screen still gets ~30s.
      await new Promise((resolve) => setTimeout(resolve, attempt < 6 ? 400 : 1500));
    }
    throw new Error("Upload validation timed out — please try again");
  };

  const handleSubmit = async () => {
    if (!cognitoToken || !caption.trim() || !selectedImage) return;
    setLoading(true);

    try {
      const walletAddress = publicKey?.toBase58() ?? "";

      // 1. Upload image to S3 via presigned URL
      setStep("uploading");
      let pendingId: string;
      let imageUrl: string;
      try {
        ({ pendingId, imageUrl } = await uploadImage(selectedImage, caption.trim()));
      } catch (err) {
        throw new Error(err instanceof Error ? err.message : "Image upload failed");
      }

      // 1b. Wait for validation and content screening
      setStep("validating");
      await waitForValidation(pendingId);

      // Paying for Arweave storage is the slowest step in a mint — a
      // transaction confirming, then the Irys node crediting it — and it needs
      // nothing but the file's size. Started here, it runs during the user
      // upsert and wallet link below. It must not start before screening
      // passes: it is a paid wallet prompt.
      //
      // Gated on publicKey rather than authMethod, matching the mint gate
      // below: an email signup with a wallet connected is allowed to mint.
      const willMint = isNFT && enabled && !!publicKey;
      const mintUmi =
        willMint && storageProvider === "irys"
          ? createMintUmi(wallet, rpcUrl, network)
          : undefined;
      const storageReady = mintUmi
        ? prefundStorage(mintUmi, selectedImage.size)
        : undefined;
      // Awaited inside mintMemeNft, where a failure becomes the user's error;
      // this only stops it counting as unhandled in the meantime.
      storageReady?.catch(() => {});

      // 2. Upsert the user record and, for an email signup, prove the connected
      // wallet. This has to happen BEFORE the mint, not after: /api/mint/prepare
      // rejects an ownerWallet that is not already on the user item, so leaving
      // the link until the end made an email user's first mint always fail.
      //
      // A wallet-authenticated caller already has a proven address on the token
      // (KAN-75); the server derives it from there.
      const userRes = await fetch("/api/users", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${await requireToken()}`,
        },
        body: JSON.stringify({}),
      });
      const { user: currentUser } = userRes.ok ? await userRes.json() : { user: null };

      // Gates on walletVerifiedAt, not walletAddr (KAN-75 follow-up): a row
      // with walletAddr set but no verification stamp is a pre-KAN-75
      // unverified value, and this is the organic re-link point for it, same
      // as this flow already is for a never-linked account.
      if (authMethod === "email" && publicKey && signMessage && !currentUser?.walletVerifiedAt) {
        setStep("linking");
        try {
          const nonceRes = await fetch("/api/auth/wallet/nonce", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ walletAddress }),
          });
          if (nonceRes.ok) {
            const { challenge } = await nonceRes.json();
            const sigBytes = await signMessage(new TextEncoder().encode(challenge));
            const signature = Buffer.from(sigBytes).toString("base64");
            await fetch("/api/users/wallet", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${await requireToken()}`,
              },
              body: JSON.stringify({ walletAddress, challenge, signature }),
            });
          }
        } catch {
          // Declining the signature prompt (or a transient failure) must not
          // block posting the meme — tipping just stays unavailable until
          // the next post. The mint below will fail on the unlinked wallet and
          // is reported separately, which is the same non-fatal outcome.
        }
      }

      // 3. Mint NFT on Solana (Phantom will prompt for signature)
      let mintAddress: string | null = null;
      let mintError: string | null = null;
      if (isNFT) {
        if (!enabled) {
          addToast(disabledMessage, "error");
        } else if (!publicKey) {
          addToast("NFT minting is only available for wallet-connected users.", "error");
        } else {
          setStep("minting");
          // The meme row doesn't exist yet, so mint events carry no memeId —
          // they're joined to the upload by session, not by meme.
          track(EVENTS.mintStarted);
          const mintStartedAt = Date.now();
          try {
            const result = await mintMemeNft({
              wallet,
              assetId: pendingId,
              imageUrl,
              caption: caption.trim(),
              rpcUrl,
              network,
              storageProvider,
              royaltyBasisPoints,
              getToken: requireToken,
              onStage: setMintStatus,
              umi: mintUmi,
              storageReady,
            });
            mintAddress = result.mintAddress;
            track(EVENTS.mintConfirmed, {
              mintAddress,
              // How long the mint actually took, so the friction is measured
              // rather than estimated from what someone happened to notice.
              durationMs: Date.now() - mintStartedAt,
            });
            addToast("NFT minted on Solana!", "success");
          } catch (err) {
            // A failed mint never costs the user their post. The image is
            // already uploaded and validated, so discarding it here would lose
            // that too — on top of whatever the mint already cost them. The
            // meme goes up un-minted and the reason is shown — on the success
            // screen too, which offers the mint again rather than reporting a
            // plain "Meme posted!" for a post that lost its NFT.
            mintError = err instanceof Error ? err.message : "Minting failed";
            addToast(mintError, "error");
          } finally {
            setMintStatus(null);
          }
        }
      }

      // 4. Save meme to DB
      setStep("posting");
      const res = await fetch("/api/memes", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${await requireToken()}`,
        },
        body: JSON.stringify({
          pendingId,
          isNFT,
          nftMint: mintAddress ?? undefined,
          listingPrice: isNFT ? parseFloat(nftPrice) : undefined,
        }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error ?? "Failed to save meme");
      }

      const { meme } = await res.json();
      track(EVENTS.memeUploaded, { memeId: meme?.id, isNFT, minted: !!mintAddress });

      const outcome = postOutcome({ caption: caption.trim(), isNFT, minted: !!mintAddress });
      addToast(outcome.message, outcome.tone === "success" ? "success" : "error");
      router.refresh();
      // FEED#GLOBAL is written by StreamHandler off the DynamoDB stream, so
      // the refresh above can land before the new meme is there. These fire
      // regardless of whether the modal is still open or this component is
      // still mounted: closing the success screen right away must not cancel
      // them, since the feed still needs to catch up either way.
      for (const delay of FEED_REFRESH_DELAYS_MS) {
        setTimeout(() => router.refresh(), delay);
      }
      // Stay open on a success screen instead of closing: the Bags launch
      // action needs the meme's public CloudFront URL, which only exists
      // once the API response comes back (see components/BagsLaunchClaim.tsx).
      setPostedMeme({
        memeId: meme.id,
        imageUrl: meme.imageUrl,
        caption: caption.trim(),
        minted: !!mintAddress,
        mintError,
        listingPrice: isNFT ? parseFloat(nftPrice) : undefined,
      });
    } catch (err) {
      addToast(err instanceof Error ? err.message : "Failed to post meme.", "error");
    } finally {
      setLoading(false);
      setStep("form");
    }
  };

  const outcome = postedMeme
    ? postOutcome({ caption: postedMeme.caption, isNFT, minted: postedMeme.minted })
    : null;

  const stepLabel =
    step === "uploading" ? "Uploading image…" :
    step === "validating" ? "Validating image…" :
    step === "linking" ? "Linking your wallet… (approve in wallet)" :
    step === "minting" ? MINT_STEP_LABELS[mintStatus ?? "PENDING"] :
    "Posting…";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm">
      <div className="bg-surface border border-border rounded-2xl w-full max-w-lg animate-slide-up shadow-2xl max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between p-5 border-b border-border sticky top-0 bg-surface z-10">
          <h2 className="font-bold text-white text-lg">Post a Meme</h2>
          <button
            onClick={onClose}
            disabled={loading}
            className="text-gray-500 hover:text-white p-1.5 rounded-lg hover:bg-white/10 transition-colors disabled:opacity-30 disabled:hover:bg-transparent disabled:cursor-not-allowed"
          >
            <X size={18} />
          </button>
        </div>

        {postedMeme && outcome ? (
          <>
            <div className="p-5 space-y-4">
              <div
                className={`flex items-start gap-2 border rounded-xl px-4 py-3 text-sm ${
                  outcome.tone === "success"
                    ? "bg-green-900/20 border-green-700/30 text-green-400"
                    : "bg-yellow-900/20 border-yellow-700/30 text-yellow-400"
                }`}
              >
                <Zap size={14} className="mt-0.5 shrink-0" />
                <div>
                  <p>{outcome.message}</p>
                  {postedMeme.mintError && (
                    <p className="text-xs text-yellow-500/80 mt-1">{postedMeme.mintError}</p>
                  )}
                </div>
              </div>
              <img
                src={postedMeme.imageUrl}
                alt="Posted meme"
                className="mx-auto max-h-40 w-auto rounded-lg object-contain"
              />
              {!postedMeme.minted && (
                <MintNftButton
                  memeId={postedMeme.memeId}
                  imageUrl={postedMeme.imageUrl}
                  caption={postedMeme.caption}
                  defaultPrice={postedMeme.listingPrice}
                  onMinted={() => {
                    setPostedMeme((prev) =>
                      prev ? { ...prev, minted: true, mintError: null } : prev
                    );
                    router.refresh();
                  }}
                />
              )}
              {authMethod === "wallet" && (
                <BagsLaunchClaim
                  memeId={postedMeme.memeId}
                  imageUrl={postedMeme.imageUrl}
                  defaultName={postedMeme.caption}
                />
              )}
            </div>
            <div className="p-5 pt-0">
              <button
                onClick={onClose}
                className="w-full py-3.5 rounded-xl font-bold text-white bg-accent hover:bg-accent-light transition-all"
              >
                Done
              </button>
            </div>
          </>
        ) : (
        <>
        <div className="p-5 space-y-4">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg"
            onChange={handleFileSelect}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={handleDrop}
            className={`w-full border-2 border-dashed rounded-xl p-5 text-center cursor-pointer transition-colors group ${isDragging ? "border-accent bg-accent/10" : "border-border hover:border-accent/50"}`}
          >
            {imagePreviewUrl ? (
              <div className="space-y-3">
                <img
                  src={imagePreviewUrl}
                  alt="Selected meme preview"
                  className="mx-auto max-h-56 w-auto rounded-lg object-contain"
                />
                <p className="text-xs text-gray-400">
                  {selectedImage?.name} — click to choose another
                </p>
              </div>
            ) : (
              <>
                <Upload size={28} className="mx-auto text-gray-500 group-hover:text-accent-light mb-2 transition-colors" />
                <p className="text-sm text-gray-400">
                  Drop your meme here or <span className="text-accent-light">browse</span>
                </p>
                <p className="text-xs text-gray-600 mt-1">PNG, JPG up to 10MB</p>
              </>
            )}
          </button>

          <div>
            <label className="text-xs text-gray-400 mb-1.5 block font-medium">Caption *</label>
            <input
              type="text"
              value={caption}
              onChange={(e) => setCaption(e.target.value)}
              placeholder="When your transaction confirms before your eyes open…"
              className="w-full bg-bg/60 border border-border rounded-xl px-4 py-3 text-white text-sm focus:outline-none focus:border-accent placeholder:text-gray-600"
            />
          </div>

          <div className="flex items-center justify-between bg-bg/60 border border-border/50 rounded-xl px-4 py-3">
            <div>
              <p className="text-sm font-semibold text-white">Mint as NFT</p>
              <p className="text-xs text-gray-500">Set a price and earn from sales</p>
            </div>
            <button
              onClick={() => {
                if (!enabled && !isNFT) {
                  addToast(disabledMessage, "error");
                  return;
                }
                if (!publicKey && !isNFT) {
                  addToast("NFT minting is only available for wallet-connected users.", "error");
                  return;
                }
                setIsNFT(!isNFT);
              }}
              className={`w-11 h-6 rounded-full transition-colors relative ${isNFT ? "bg-accent" : "bg-gray-700"}`}
            >
              <span
                className={`absolute top-0.5 left-0 w-5 h-5 bg-white rounded-full shadow transition-transform ${isNFT ? "translate-x-5" : "translate-x-0.5"}`}
              />
            </button>
          </div>

          {isNFT && (
            <div className="space-y-3">
              <p className="text-xs text-gray-400 bg-bg/60 border border-border/50 rounded-xl px-4 py-3">
                {storageProvider === "irys"
                  ? "Your wallet will ask for up to 3 approvals (top up Arweave storage credit, upload signature, then mint), ~1 min. Later mints skip the top-up."
                  : "Your wallet will ask for 1 approval: the mint itself."}
              </p>
              <label className="text-xs text-gray-400 mb-1.5 block font-medium">NFT Price (SOL)</label>
              <input
                type="number"
                min="0.01"
                step="0.01"
                value={nftPrice}
                onChange={(e) => setNftPrice(e.target.value)}
                className="w-full bg-bg/60 border border-border rounded-xl px-4 py-3 text-white font-mono focus:outline-none focus:border-accent"
              />
            </div>
          )}

          {/* The Bags launch card only exists on the success screen below, so
              a user looking for it in the form has no way to know it is coming.
              Gated to match where BagsLaunchClaim actually mounts. */}
          {authMethod === "wallet" && (
            <p className="text-sm text-gray-300 bg-bg/60 border border-border/50 rounded-xl px-4 py-3">
              Token mint comes after meme upload.
            </p>
          )}

          {!publicKey && (
            <div className="bg-yellow-900/10 border border-yellow-700/30 rounded-xl p-4">
              <div className="flex items-center gap-2">
                <Zap size={16} className="text-yellow-500" />
                <p className="text-sm text-yellow-400">
                  NFT minting is only available for wallet-connected users.
                </p>
              </div>
            </div>
          )}
        </div>

        <div className="p-5 pt-0">
          {loading ? (
            <div className="w-full py-3.5 rounded-xl bg-bags/20 border border-bags/30 flex items-center justify-center gap-2 text-bags font-semibold">
              <Loader2 size={18} className="animate-spin" />
              {stepLabel}
            </div>
          ) : (
            <button
              onClick={handleSubmit}
              disabled={!caption.trim() || !selectedImage || !cognitoToken}
              className="w-full py-3.5 rounded-xl font-bold text-white bg-accent hover:bg-accent-light disabled:opacity-40 disabled:cursor-not-allowed transition-all hover:scale-[1.02] active:scale-[0.98]"
            >
              Post Meme
            </button>
          )}
        </div>
        </>
        )}
      </div>
    </div>
  );
}
