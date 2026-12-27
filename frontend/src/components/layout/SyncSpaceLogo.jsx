export default function SyncSpaceLogo({ className = "w-8 h-8" }) {
  return (
    <svg
      viewBox="0 0 32 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`${className} shrink-0`}
      aria-hidden="true"
    >
      <rect width="32" height="32" rx="7" className="fill-on-surface" />
      <path d="M7 9.5H25L21 14H7V9.5Z" className="fill-surface" />
      <path d="M11 18H25V22.5H7L11 18Z" className="fill-surface" />
    </svg>
  );
}
