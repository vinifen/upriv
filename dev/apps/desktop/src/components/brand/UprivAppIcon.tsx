interface UprivAppIconProps {
  className?: string;
}

/** Inline app icon (same paths as mobile `assets/brand/Upriv-icon.svg` and the `index.html` splash). */
export function UprivAppIcon({ className }: UprivAppIconProps) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" className={className} aria-hidden>
      <rect width="256" height="256" rx="52" fill="#0f172a" />
      <g fill="none" strokeLinecap="round" strokeLinejoin="round">
        <path stroke="#f8fafc" strokeWidth="16" d="M34 98H41V139C41 165 79 165 79 139V98" />
        <path stroke="#6b8cff" strokeWidth="8" d="M98 156H234" />
      </g>
    </svg>
  );
}
