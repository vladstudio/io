interface LogoProps {
  size?: number;
}

export function Logo({ size = 16 }: LogoProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <circle cx="10" cy="8" r="3" strokeWidth="2" stroke="#E55E1A" />
      <path d="M4 5V11" strokeWidth="2" strokeLinecap="round" stroke="#E55E1A" />
    </svg>
  );
}
