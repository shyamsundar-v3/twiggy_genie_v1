export function Genie() {
  return (
    <svg viewBox="0 0 100 100" aria-hidden="true">
      <path
        fill="#ff683e"
        d="M9 55C9 32 30 20 53 23L70 11 68 26Q94 34 91 59Q89 82 57 84L32 95 35 82Q9 76 9 55Z"
      />
      <g fill="#fff9ed">
        <ellipse cx="39" cy="52" rx="5" ry="8" />
        <ellipse cx="63" cy="52" rx="5" ry="8" />
        <path
          d="M18 1Q18 16 33 16Q18 16 18 31Q18 16 3 16Q18 16 18 1"
          fill="#ffc42b"
        />
      </g>
      <path
        d="M44 66Q51 73 58 66"
        fill="none"
        stroke="#fff9ed"
        strokeWidth="4"
        strokeLinecap="round"
      />
    </svg>
  );
}
export function Meal({ kind }: { kind: number }) {
  return (
    <svg className="meal" viewBox="0 0 150 115" aria-hidden="true">
      <ellipse cx="76" cy="96" rx="55" ry="7" fill="#35271a" opacity=".1" />
      {kind === 0 ? (
        <g transform="rotate(-13 76 60)">
          <ellipse cx="74" cy="68" rx="65" ry="31" fill="#29825b" />
          <ellipse cx="74" cy="64" rx="65" ry="30" fill="#58ae68" />
          <path
            d="M12 67L135 61M34 48L53 65 36 83M70 38L87 64 68 90M102 41L116 62 101 84"
            fill="none"
            stroke="#93d083"
            strokeWidth="2"
          />
          <path
            d="M25 33L115 26Q139 30 131 55L41 72Q22 74 20 53Q18 40 25 33"
            fill="#ffb438"
          />
          <path d="M29 33L117 26Q125 27 129 34L36 46Z" fill="#ffe283" />
          <path d="M45 56L131 42 131 55 41 72Z" fill="#e78521" />
          <ellipse cx="32" cy="53" rx="13" ry="20" fill="#ffe8a0" />
          <ellipse cx="32" cy="54" rx="9" ry="15" fill="#ab5123" />
          <path d="M25 60Q27 44 40 52L39 63 32 68Z" fill="#f5b41b" />
          <circle cx="35" cy="56" r="3" fill="#489652" />
          {["#fff1c4", "#ee5426"].map((c, i) => (
            <g key={c} transform={"translate(" + (80 + i * 29) + " 77)"}>
              <ellipse rx="16" ry="11" fill="#ddd6be" />
              <ellipse cy="-4" rx="16" ry="9" fill="white" />
              <ellipse cy="-4" rx="13" ry="7" fill={c} />
              <circle cy="-4" r="2" fill="#3c8951" />
            </g>
          ))}
        </g>
      ) : kind === 1 ? (
        <g>
          <path
            d="M73 56L120 7M80 60L134 16"
            fill="none"
            stroke="#603521"
            strokeWidth="5"
            strokeLinecap="round"
          />
          <ellipse cx="73" cy="55" rx="57" ry="20" fill="#b53f28" />
          <path d="M20 57Q30 21 61 30Q89 8 121 48L121 62Z" fill="#ffd466" />
          {Array.from({ length: 11 }, (_, i) => (
            <path
              key={i}
              d={"M" + (25 + i * 7) + " 54q-5 -26 17 -17t12 24"}
              stroke={["#e1871f", "#ffed93", "#f9af23"][i % 3]}
              strokeWidth="4"
              fill="none"
            />
          ))}
          <path
            d="M16 54Q73 78 130 54Q116 94 87 96L58 96Q26 89 16 54"
            fill="#ef5835"
          />
          <path
            d="M23 67Q73 86 123 67"
            stroke="#fff1cd"
            strokeWidth="5"
            fill="none"
          />
          <path
            d="M39 39l12 8m23-13 10-6m15 23 11-8m-50 14 6-9"
            stroke="#39834b"
            strokeWidth="6"
          />
          <path d="M35 50l10 6m40-14 9 6" stroke="#f44c20" strokeWidth="5" />
        </g>
      ) : (
        <g>
          <path d="M22 61L126 57Q129 98 73 97Q22 96 22 61" fill="#4794b0" />
          <ellipse cx="74" cy="60" rx="52" ry="19" fill="#fffaf1" />
          {["#ffbd44", "#ffcbb6", "#f48673"].map((color, i) => (
            <g
              key={color}
              transform={
                "translate(" + [52, 94, 74][i] + " " + [55, 55, 34][i] + ")"
              }
            >
              <circle r="24" fill={color} />
              <path
                d="M-18 -9Q-9 -24 8 -17"
                stroke="#fff"
                opacity=".6"
                strokeWidth="5"
                fill="none"
                strokeLinecap="round"
              />
              <path
                d="M-12 6l6 4m7-13 6 4m3 7 6-5"
                stroke="#88412f"
                strokeWidth="3"
              />
            </g>
          ))}
          <path
            d="M75 15Q75 3 85 2"
            stroke="#27754b"
            strokeWidth="3"
            fill="none"
          />
          <circle cx="74" cy="16" r="8" fill="#c92832" />
        </g>
      )}
    </svg>
  );
}
