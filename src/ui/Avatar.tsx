import { User } from "lucide-react";
import { useState } from "react";

export function Avatar({ src, name }: { src?: string | null; name?: string }) {
  const [unavailable, setUnavailable] = useState<string>();
  return (
    <span className="avatar-image" aria-hidden="true">
      {src && src !== unavailable ? (
        <img src={src} alt="" onError={() => setUnavailable(src)} />
      ) : name ? (
        <span>{Array.from(name)[0]?.toUpperCase()}</span>
      ) : (
        <User size={18} />
      )}
    </span>
  );
}
