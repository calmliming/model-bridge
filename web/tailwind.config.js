/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{vue,js,ts,jsx,tsx}'],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        // 品牌信号色：精密钴蓝（克制用于路由脉冲、焦点态与关键链接）
        primary: {
          50: '#eef3fe',
          100: '#dce6fd',
          200: '#bfd2fb',
          300: '#92b3f7',
          400: '#5d8af0',
          500: '#3362f0',
          600: '#1f4fe0',
          700: '#183eb8',
          800: '#193594',
          900: '#1a3075',
          950: '#111e4a',
        },
        // 品牌桥接色：翡翠青绿（呼应 MB 标识桥接弧，用于状态与第二数据维度）
        bridge: {
          50: '#eefbf8',
          100: '#d4f5ee',
          200: '#aaeae0',
          300: '#72d8cb',
          400: '#37beb1',
          500: '#16a396',
          600: '#0d8a7e',
          700: '#0f6e66',
          800: '#115752',
          900: '#134945',
          950: '#062c2a',
        },
        // 精密建筑石白与墨黑中性阶（去蓝白 SaaS 感）
        gray: {
          50: '#f7f7f5',
          100: '#eff0ec',
          200: '#e2e4de',
          300: '#ced1c8',
          400: '#8b919c',
          500: '#636a75',
          600: '#49505b',
          700: '#30353f',
          800: '#1c2028',
          900: '#111318',
          950: '#090b0e',
        },
        // 辅助中性色（对齐石白-墨黑体系，避免旧视图产生蓝灰割裂）
        accent: {
          50: '#f7f7f5',
          100: '#eff0ec',
          200: '#e2e4de',
          300: '#ced1c8',
          400: '#8b919c',
          500: '#636a75',
          600: '#49505b',
          700: '#30353f',
          800: '#1c2028',
          900: '#111318',
          950: '#090b0e',
        },
        // 深色模式中性阶
        dark: {
          50: '#f7f7f5',
          100: '#eff0ec',
          200: '#dfe2dc',
          300: '#c3c7bf',
          400: '#8b919c',
          500: '#636a75',
          600: '#3a404c',
          700: '#272c35',
          800: '#181b22',
          900: '#111318',
          950: '#0a0c10',
        },
      },
      fontFamily: {
        sans: [
          '"Plus Jakarta Sans"',
          '-apple-system',
          'BlinkMacSystemFont',
          '"PingFang SC"',
          '"Hiragino Sans GB"',
          '"Microsoft YaHei"',
          'sans-serif',
        ],
        mono: ['"JetBrains Mono"', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'Monaco', 'Consolas', 'monospace'],
      },
      boxShadow: {
        card: '0 1px 2px rgba(17, 19, 24, 0.03), 0 0 0 1px rgba(17, 19, 24, 0.01)',
        'card-hover': '0 10px 28px -12px rgba(17, 19, 24, 0.12), 0 2px 6px -2px rgba(17, 19, 24, 0.05)',
        elevated: '0 16px 40px -16px rgba(17, 19, 24, 0.16), 0 2px 8px -2px rgba(17, 19, 24, 0.06)',
      },
      transitionTimingFunction: {
        architectural: 'cubic-bezier(0.22, 1, 0.36, 1)',
      },
      animation: {
        'fade-in': 'fadeIn 0.22s cubic-bezier(0.22, 1, 0.36, 1)',
        'slide-up': 'slideUp 0.24s cubic-bezier(0.22, 1, 0.36, 1)',
        'slide-down': 'slideDown 0.22s cubic-bezier(0.22, 1, 0.36, 1)',
        'slide-in-right': 'slideInRight 0.24s cubic-bezier(0.22, 1, 0.36, 1)',
        'scale-in': 'scaleIn 0.2s cubic-bezier(0.22, 1, 0.36, 1)',
      },
      keyframes: {
        fadeIn: {
          '0%': { opacity: '0' },
          '100%': { opacity: '1' },
        },
        slideUp: {
          '0%': { opacity: '0', transform: 'translateY(8px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        slideDown: {
          '0%': { opacity: '0', transform: 'translateY(-8px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        slideInRight: {
          '0%': { opacity: '0', transform: 'translateX(16px)' },
          '100%': { opacity: '1', transform: 'translateX(0)' },
        },
        scaleIn: {
          '0%': { opacity: '0', transform: 'scale(0.97)' },
          '100%': { opacity: '1', transform: 'scale(1)' },
        },
      },
      borderRadius: {
        xl: '0.6875rem',
        '2xl': '0.875rem',
        '3xl': '1.125rem',
      },
    },
  },
  plugins: [],
}
