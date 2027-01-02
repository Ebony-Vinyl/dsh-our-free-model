
    // ── EAC router ────────────────────────────────────────────────────────
    // Real channel logos carried over from the upstream Channel Pack client (see
    // vendor/channel-pack/NOTICE.md) — the same artwork users know from those
    // products, embedded so no network fetch is involved. Channels without an
    // entry fall back to their two-letter tile.
    const CHANNEL_ICONS = {
      'qodercn': 'data:image/png;base64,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',
      'qoder': 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAALHElEQVR42s1aeVAUVxr/9UzDIIgiiAJRES2PmPVkS7xK47lE0cQDFSOeqFHX+1YuNcao8YhCFA9Y0agQdePtajR/JOLqllsBXY3xBjciiIugMMAcy/eYbrub7pnBmNr9qrqmXx/vfb/vfXcPjyrSAbBAQlarFWaz2Ven033EcVw/q9XaHkAAAA/hvvRZYSycC2OLxcLOhV/hnOM4eHh4QKfT4dWrVygoKGDXdDpdqcViyTOZTDcLCwt/SE9PP7Nx48bntvdFHjmg2AoU80rmbQv7AIjW6/WTAXiyFzhOxrTieVVy9LzJZIJer2dAiAiExWLx0Ol0QQaDIaihn9+gYUOHxvr7+V1KSzt0NDMz81apsewOm8fGF6/CfG8AewE0doZRLWBa7wrPcwDtsHhPAYLtTHlZGZ4+feo+bPjw/iPCwzukJCcnfbbm0/8Yyyue2abz5BWLRABIAWB4E0ZrRBwnqhXNTUft2rVlIMqMRnaNdgmA7+iIiGXv/eG98o8jxhw3lpfnCzsglbwq8zXnjRMZUwNN15l9mM0MiJSkINw9PFBaWoq8vDz4+PjA3d1d71vfN25sZKTHnuTkrTS3sAOk86k1ZZ4muHXrJi5euIirV6/gwf0HKCktgaenJ1q1aoVe77+PsLDBcHV1VQVioWsq16UgWrdujcePH8PFxQXPCwpQUVGhH/Lhh1P8AwIOrl37WRFvmzgaQCNn9bikpAT79qViz65duHPnjurzWZmZ+CY9HfFxcZgzZw7GfDwWBoNBnEdQG1IVwSuRTQi7IwXRNCgIv/76b5SVlyMoKAj37t71HjRwYMymLzYcpR3wBTDZWan/7exZLFm8GI8ePXTq+Wf5+YiJjsbOpJ2YN38+Pho6VNDp1zthsai+KwXRsKEfAgL0ePnyJRNCbm7u4LHjxm8hAB8JrtIekXRWxscjMWFbtQVpwgYNGqBt27ao6+XFdPaf164x/RUoJycb8+fNxY4d27FgwUIMHDRIlLZgK8wmFLYiBUFUVlYGs8WMNm3auDYNCupNAPo5Yr68vByfTJuGo0cOy657e3tjbOQ4DB02jDEvBVRcXIzdu3bhq8QEFBYWivd+uX0b06ZOQegHH2D79h0yQzeTYBRGzfO8DIRX3brM5dZydwfv4tKLALS3xzxJe97cuTLmOU6HyMhIxMbHMxBSGxF+yZDnzpuHyHHjkJiQgJTkPSziCpSdnc10mnbW4OoKnV4v2oQgfS2bcON5to5er2/D29IDTdq1cye+3r9PHJNH2fLlVoyOiJBJT+ucAMbExmJyVBS2bN6EA19/TZ6EBTIKVsTkq5IS6HU6GNzcmH04YxO2YFefF3IbNbr988+Ij4sVxzT5nuQUhA0erBnglECEXfH398fn69Zj0uQoTI2KYi6U5iMAwm9xURGpBWrVqqUpUNpZCQiet+c2o6NXyAwxOiZGxry9aK0ERjaxZ/cupO5NZS6xfn1fUSjSNU0VFSgsM8JgcGO6LjV04VcKQhMABabvzp8Xx127dsWs2bNlUnUmEhOdPHECy5ctQ27uE/GZgoJnzFN1Cg6WvWuy/RqNpaioKIeXVz1myJT4SQ1bAKEJYGdSksgkSWn1mjXgeRdV5rUkT4tGr1jBJK98h/R///79COnShZ3TIX1XT+m8yYwXL17Ay8tLdOVKEKoAKNKePn1aHHfv0QPBwX+sUWJHhvrJtKk49u231e6FjxyFRYsW4Z1GjRjjxAwxR+kCHUajkRk580QmExtL7ULwUJo7cPlyBkpLSsTxqFGjRXVwRv/pd/GiharME4WEdEaTwEBZ8UO7TAcBoLgTGxtT5XatVan2tsRE6Gw8kHDo0ASQlZklG/ft17dGdUBKcjL2pabKvJdZFmW5agKRVnHkLlu3fhfrPl8r3o8YMwZdu3VjyZ90VVUA9+/dE8/reXuzPMRZevjgAeJiY2S6unLVKmYLImBOnlYrgdB1Ynj9unUQqsiMjEvo1r07i9ScIwBFxUWydEFLfdRiQFxsLLMhgRYvWYLBQ4YwAJJ6ttqcwlzCQblVYNNAJhCiu3fvqvHB8erpw2umdDXQ/aysTJw6dVK816lTMObNX4Cc7GxFfuNSzdWqAfH38xcBPH/+nBm8QmBW3tnCxZ4RC4uS7ktzmZWrVzH9f/LkiWzhet71VCs3JSg9/zrIkUtVBjW7caCmRGnuqZOvpR8cHIxu3bqz859++kn2bIsWLR16tepSgtoOOAfAmcVu3LiB/Px8cTwifKS44NmzZ8TrpNtUVWlJvaZ8vLUdyJRImRbq2bNnVf7/yy/IuJQh3uvTpy/z9WophzOq6hQA7g0AZEsM1c3NjQUqoi82rIfZbBJbKeQetTLW6uecXc+lCcDV4CpJK0qrOgcOtrik5HWxQmGfjosXLuDI4cMSr9SJpSVKxrXzKavDXVAFEBDwjnhOGeTLV6/EYkLTU0lcL4HNycnBzBnTZUzFxsUzr6Q0RC31kQZ6zpbsObUDbdu1lRXz58+dY3WvIy8heiSjEaPCR1DnQLxGFVyvXr1Upa8VFJ0hVQB9+/ZjpSMlVUSbNm1kXQTq6zhDlITdvn1bHL/7bhusW79BUx2U9iDuyJsaMaUPw4ePwMGDB9j4elYWFi5YgE2bN4sexFmilPnAoUNiAWLPu1TbAc6xY9F0o0uXL2dpQVFRVV60L3Uva4ms+nQ1QkK6OMV8ULNmOHzkKPP7zrTjHdUZNYoDgYGB2LotAVGTJ4nl3JUrf0fogAH4U2golq+IRrt27TQXGjhwELYlJMDbx0eTCXuNX2c74XYDGbUBK0wVmDNrtugmWWQ9c4YZNqnZ4qVL0bx5c1aEC0QFyO7kZLvdBXvda2eisfC+w0gcHj4S7dt3YDk+MS520cxmpKen4dixb1njtk4dT1lJ+jQ3lzVlHTHiqAWvdU04JwCUvNt18i1btsTBQ2msU7F65Sr8+OMP4qKUxFHXTdnNO3fuHKZOm1ZjqdaQTASAeh0tnHm6c+cQHDtxAhcvXsDaNWtw7do1zWepCTxq9GjUrVvX4bzUe7px4zpatWqNOnXqaIBR9UP5BCDLWQBCO6Rfv/7o3bsPThw/js/WfMoSNiU9evQIEyeMx969qfC0MaXWdz196hQr4KmMJfc9fsJEtnN+fn5iHKqKxJzabl0nABcqT4bXdO8oJSAjp07doYMHWP2arai8KBfq2iUEs2bPQf8BA+Dr64vS0hLc/NdNfP/9RSaA+/fvi89T1bV500bW0aaG1z+uXhXv+fsHVLMBq9X6HQH4a6Xj2GCvR2rXjfE8a7EPGz4Cf0lJwZbNm5GX91S8T5+HlixexA4KgmT8Ws1baXF0OSND0UsaWe0xAIcJQK7ts+qM31IPuLu7Y8bMmRgbGYntXyWylroQBKXNLlUhuLhgyJAhrNX48GH1Lz8zZv4ZoaGhSjeclpSU9Ii3bcXKSlugbM0Pv5HICJcsXYaoKVOw9cut2L8vVfy6olTBFi1bIiwsDOPGT0CTJk1YwCS1Sks7xIr5oKBmmDhpElM/hVst4Dguevr06WJRn1dZk0yqTNmPv60qzcenPusHLV22jHmrWzdvsj6nm5sBTZoEomPHjmjUuLG8QOd5lvXSYac6ow4Z+eccMRLbduGM7UbS2yw1KRr36NGDHW8ScVWYn1OZ8R+RBjKpVSfbbII+eDfA/xcV2AR8RNlWEf/sYQNBbekOlUOyi7EkxP8x4+Rt0mzfsnMUO6MT/uwhA0HR2Wq1Tq28voo6JAD62z4G0mcVl9+ZYUp9qT9z3RajvqGWq4pKMZ7/CwW2lP0RDcI/AAAAAElFTkSuQmCC',
      'cline': 'data:image/png;base64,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',
      'raccoon': 'data:image/png;base64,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',
      'zcode': 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAgklEQVR42u3XsRGAIAyF4UxgYe0g7j+FpZtgRwN36stLAhruqP+v4ICIdNaybsViy92yCj+CeMW7CO94gwgFRMUrIgFTAPbzgPe/Aa5nAInTAGicAtDE1QBtXAVgxGEAeuIpAFYYArDj81xEoQDLd+A1ID8k3wTkXDDEaDbEcBo1nl/XXoK4yMqvMgAAAABJRU5ErkJggg==',
    }

    /** The plugin's own brand mark (user-supplied artwork, 128px JPEG). */
    const BRAND_ICON = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAYEBQUFBAYFBQUHBgYHCQ8KCQgICRMNDgsPFhMXFxYTFRUYGyMeGBohGhUVHikfISQlJygnGB0rLismLiMmJyb/2wBDAQYHBwkICRIKChImGRUZJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJib/wAARCACAAIADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD0W01Wz0XwZpV9elyn2S2jjiiXdJNIyKFjQd2Y8AVteDrKbRNBe61lBDq2ozveXybgzbycLGMddiBF444Ncdo15p6eJPBUWsXEdvaQaOJrETKds14URBg9Nyx7yM/3s1qfFfxXa2+lw6PplxHLq9+D5ckRybSEcNNnsf4V9z7VSTeiLv1ZyXxY8Y2+o311pmkOyWEQEOo3kT7Tcv8A88IyOmOjt/wEdCa8ou5mknVAVWNAFjRRhUH90DsKs35UJDDarst4hiMeo7n8fWs6+QiEvET5rnav+z6n8BXtUKKpLzPOq1HN+RFeM1zJtRv3CHDEfxMO30FIo6KPoKnt7J1gRFwqYBXP86mgtXDtxnaCeO1dBiBjdSoJyo6t6mpACqg9cntWjZ6c0sjpOxVY8ZA65Pan3OmSJIFg/eK3GTxtPvTs9yOZXsZqnjjjPFV3lljY7iDg4wB1q4beQR7ipxv2fjVKaMByZB1+UY7Gpa7lJlmWNJYGVwCjD5gaoQTS/wDHtkPgfIx6lff6Vdjj6Oz5HAJ9KivYcOAqhHQ70cDGcdjSRTH2/J/eAYzg56V6R4H8Srdi18N6zqDWlxDJu0bVWPz2c2MCMk9Ubpg8EHae2PNvMV0jYH5XHC+lVZ4xJHsmXcjcMPaoqU1UjZlQm4O59WaRe32r28sGpym01C3fyLqzg4EcgGcg9SrDDKfQ+ua59vhy2l2eq3vhvXbqwv5k8yK2IU2ZZQTtkTGWByRnIIGMdK5/wN4xmm0uLUbyUSatpCpZ6kX4+1WLNiK4Pq0bEBj6FvWvX/332BxcKqy+U24L0Bwa8ScXF8rPUi1JXR4t4PttO1rwjD8QvEOoXsOn6ZEU0yFHxHDFHGImfy8fNI7hsd+QK881S8C391eshjvNQA/c/wDPvEMhV+vJJ9STUVjPfaZolp4dvsmz0VVlZs/LcvIPMhwM8ABtxHrj0rJaY3Vw08oZpJDn8K7cLSv77OavUt7qLPnE3GXOT7dMVHcxl/NkDcL2/nUiokUZcjOevqKl2gR7du71B716RxFdLpzIPNwqkADAwAK0rCeO3YswJZsDIHbPNZOrSLFbmWXKxopZj2FWLNxIm4L8uAB+VO+omtDoNPlWUSkN8xkLY747UXt8lsyptLseSM4xWRyDwcfQ0jZPX61XMR7PW5Ya6LwyoVwXk3D2FZ98wz5hH3n6Dtmpyw28/pVe6gmuolt7dxHPNIkcbN0DFgBmob7mij0RIgHlgk4XuKZOrO2WlJVeQD2qGNZXhbzEaNvuvGesbDhlP0IpJJRFGqKMkryc0k1JXQNNaMUIN0aqpUMN3I6dj/Q1HKGYYXoeDUk1wpiBT7yYOe3uKRArIQxw2SMVRJpaTqcuiXUWpGNLhY43iuLdz8s8DrtdD+Bz9VFe3+A73xDqXhmWNL+W7lsd1rLIzLhgq5Rsn+9GUNeAPcL5exgSw4xitvwTf6zY2V7JYa7e2DriELb7NpRUATcGU7jjjPsK4sRQdRpx3OqjWUE1I5KO4MGm2FjJO91PKRJLMxJ3MwyWJ9gAo+lbNv5ZiDRqVXsD2rDsXS4tLOQW7wyhWZvM67dqCPj6Fj/wKtq2JWLy3AyOK1oNOOmxFVWlqQTmbzlBwA5UE9verjKWbIbAx0qpduwaM7h9/j8qmjZ2Ay4C9fcjHOK6DE0tH0g6vc3AdC8FnA8rAjIeUqQgP05b8qybWEtbR7Ts3Kp4+lfQXww8MQ6d4SiN3GDc38bPMSOQH/8ArYH4V4vdaW+nX9zpkzAPZTPAeOu0kA/lg151Ct7TES7dPkd1anGnRj36/MzgNrgHPNOVCOpOCeKsTwfKWTgjjPrUsMCEo4bcv869KxwcxXSDJySencVd0nT3uNW0yEcmS6jxx3Bz/Slu1EFpNPsHyocD1Pau2+GWl/avE9rOcMlnG05yO+MD+dY1pqNN+hpSjJzXqZvxM8IXejXR1aLEltO2J2QYAOMBsevY/QH1rhGtUI3OhOODX1LrV7plramLVGjeO4BQW5Xe82eyoOW/CvCvGXhS80TbcfZp7fR7iTFuJGDPDn7scpHQ+n5E5rzcDVsvZy+R3YuPM/aL5nEfZVVDhtwYHII7VBbocxP2znce4q7LvSWSFlAZFzgf3T0qOzVZLOMHkAn+desecSPBE4Y7AGb+Kn+H7kx3clq8ihJ4W2qTgl19Pwz+VRzZdCqHFZeuQg6d5sbbHt5AwYD8P60pNpXQ9G7FHwvJNeNPdXM8lxcyiNXllbcxCrgc+wwB7AV0qjftY8FSfxrn/COF03IXY+8D5h1BC810RPbpzxWVBJU1Y0qu8tTNvtolg46y/MPWum8G2Ca3q1npqsjCS9ET45wFwW/8dBrntRQPAJMco4JPfFdz4Jk0fwh4i0vVNb1G3soG0uTUJFkcCRnII4TOSWDcDGTtOOlTXq+yj6lUqbqO/Y9qlsdX08Z0S7juIF/5cb8nAHoko5X6MGH0rx34oxXcWvzahc6Pcaeb6DcA7B0aZBghXXIOQFPbvXrNn498EXcaNB4t0ht6hgGu0U4PqCRg+1UfGJ03xJorWNvqGlzTK4mtpU1CMlJB0OO4IJBHcE14dGq6clI9SpTVSPKeLWPk3lnHNGx2yjlTwV9R9QavWsAXdG4G4cggY/GtqHw3enS57iG1mTUbA+Vf2y/vBIoH7uaIj73y4BA67c9eKy4XEtj9oAKSIW29wwHB2+v0r2KVf2kfM82dHkfkJDarczOpCvFBFJNMCM4Cqdv/AI9g/hXe+AdL1VrWSazvPsVvct5HnRwh5NidSC3AyTjoeRXJQJqtppzu9k9naa3bxI9y0RkAiLBt6Fc/MBkFCf5V6T4i1TT/AA14Vs2gtrq5tY0HlJbOFZ0VclmPUDuTivPxFV6vo9vkdtCmtI9UdBp2kWOnTNcRq0l3INr3Vw++Vx/vHoPYYFXLm2gvLeW0uYEuIJlKSRSLuVwexFfP3if4n+P9Osxc6b4NttGs5cCC5vFMjyZ6Fd5G78ARXmuueOfiTq0b/b/Et3HDjLR20ghX8kArlhTqVNUbTlGGjPVfiZ4CudFtpvEOiXC3elxRkvGTuliTvhujqPzHvXAWRzp0e0j7zdPrTpPAvizwrqPhx7bWHkm1GcW1usayCKMNg4IbgoQxJGMYBqxZ6ebe2EQdHUFirRqQpG44wOwx09sV6mDqzlJwlqcOJpwjFSWhXK9ap6wFGk3gZsAx59+K0SVEIULznk1g+IGP2W85JAiAAHX8Pzr0pbM4Y7jbJJNKtFguJkkVII5/NA2/KRnp7YxXURRxSRLIp3B1DA5rnPFU87X1pbPps2nCLToI2M4Cv80asrbQSAvQjPPzdKs+EL9prRbOaQtLEuUZusif4jofwrChO6UTStF7mtNaedaT28bYkkQqp64J6frWd4X8IXfjTxbpMfiK4meLUYXtxMH2GOaBMeTnBxhQCB3DA+tbbbuHiIDDke/tXUfDnVdIttavba/nKw3Jiu1iK821whwJQRyARhcj0561hmEfcUuxtgZXm49zjfFnw28OeEfGH9k6jp+o6pa3NpHNaeReiJi5LBgSUORkegxWBB4LRNbS3jtnihky6srF0iHoWIGccDPevqTxtoVh4qsrO4Eq2up2LM9tKwJQhhhkOP4TwfYgGsXQfDeoLaiCe2htmDEOS4cSe4x2+uK5aMsPKN5vU3rRxEZe7Eq/BPT5YvDOr2MzyxSpdmMTwyY+Qxghl7Bhk849K7Cy8JaBaW/kfYBc5+9JdMZXb6k1a8N6TFounGzRg7PK0skgGMsfb0AAFbDKNuRzXHUced+z2OmHNyr2m5S06xtNMtFs9Ot0tbdSWWKPhQScn8ySar+ILGTVNB1PTUfZJeWksCt6FlIH64rSCkkAd6V1x0HGOtYa3uaJq1j5xtvCFtqumCyJa0eDCvKVzIrjgqQffPFGseC1v4ofD9pGHvZAkdvKB820nBZj/dAyTnpivddSsNO8yWY2MH2i5wJJdg3Nj1NZbrp2kRXN/wCQsRZQZpI4yzMOw4yfwr03mMIqyjqckcvqTd+bQj8dHSdL0RNQJM0thbtZWCseBJIoTcPfaDz2ANeKTRP9mCW8LKpAQH0H/wCqvQFml8aakjrbumn2zEQpIMFj0Ln37Adh9a6uHwpZLBswu4LxxxXJQxfsru2rOutg/aWTeiPBLxFijd2wgRCzEnoBXEyO0lnKZ8+ZdT7sE/dUKGI/9BFetfEvQTabkSLakhG8e3p9DXmGo6fKiKA3mSYdmKjgDtgfjXrQxHt43j8zzJ4d0ZWl8i1eX39uyHUZEaHzIIkVXOcBI1QA+2F/WqWl2RNxDHApiEas6MvG08d61tLt/M0mCMhUZo1+YjoMDkVK+LdWmjQfJGwC5xwOcV0QguRWMJS95lWe81K3vBLGwYFQJI2HyEj+LHb3xXQ+EPE0kGvWjWVpFbanODbJLNKojkBwfLLEfxEDA9RUUEVrqNrEPMV94+RsYaNupQ1ga/pUlvb5aPzoVkBfj7gzjJ9uetOrDng0KlNRmmfU2nyXUlnC19HHFclR5qRElQ3cAnnFaNg377GO1fM3hb4j+JfDsYgluE1ixjGfKvmPmIo7LKOf++ga9u07xxDFZx3Op+HdVsFeMSM8UYukVSM5JQ7hx6qK+YqYapSlqj6SOKp1I6M73tXO+L9W1nSpLFNNW3ZLtjFulQkxv1z1xjGePaqA+JvgIWJvD4ltliCFwHR1ZwB/CCo3H2FZ0fxH+HXiZDpv/CQx20j/ADxtdI1vtZeQys4C5HpnnpRaVtDGLipe9sV9YbxBPbSzvrssjopcRBfLQEc5G3HPHfNejWMz3WnWtzIcNNCkhGO5UE15XqniLw7a28ovvFGkm1U7ZZLaYySOO6qgGdx6daZpnxw8O3upxaXZaFqrB/3du2I13sB8q7S3GcdSeKmmpu+h0Yl0lZQPULyIycryV6VyfjK8fTrFIs7JJjhDnGfpWP4n8S+N73TZW8PwaXo0oGR9qkM8pHfnGxT9d1cz4f0e4uNfgl1HV7vWr58GS5uWyqnuEXstKVJpczFSrK/Kj0rwdp4tNNWQqA7810K560+3gWKFIgOFGKeUAIAyBWfKypVE2eY/F4BrbCjLMoH41y/hXwhJdxyzXMf/ACzyMjqME16Br2nyapraRMuUjOfrXSxWqWlhJEgHETZwPY1cas4pxi9xypwdpSWqPlDRVuRoVv5zs05iUk5x9B+WKvTIGg/eEFlUsffA5FV7F1eytCAREkSfMf4m2j9BSXMCeZbiXzpd0u0LCcOdwx8vbP14619bB+6j5aW7M2wnuLee2nhlUv5qiSNuN654ye5weort5Gjmt/OB+UnBz0xnBFR2XhbTra4WR3nu2QbhHMRtU+pCjBI/Ks7x5qg0azt7a3MXnXbmUsQD5aDHb3OKpe4m2ZNqo0onN3RtLDXTZsA1pbXCmdsbtsWQxXHc4JGPavruW303WrHT7vSJXtVvESa2kii2iSJhkbgR/dOcda+KkkM/mPu3yMxdi/O4nkk/Wvq268e3S/C0eMLfSW04SW2II5HX5ZD+7RlA/hLHI9hXlYmTk01senQSirHnHxE1Ky1S58W+HY03w6TpxEd1EhZWaORWdPRFzgZ7lSPSvE51tlOTiQA8x9Q3t7Zr6L+DXhe7k8Ca1qqpHPea0GggjuG+SRVBA8zKn5TIST1BA6V5ja/DvXpPFlvoOraNPY3M5aW5lWBfL8sfeePb8hXoAARjI6VMbRbTKldpM5vxLfWV7PYhNPksCLZCFEZUKMYCj+90zuroPhvoy3PiLTrxI3aOBzJhPvMQpx9OcV2XxQ0GfVdHs/EP9gz6Qun4sntJrcJL5W8orsAx43KNuB0Y5PQnt/hRosMWjh5oDG4+8rKAQfT2rmlX5Kei1Z0woqc9Xoistrqha8meNlEhDRQ9VQAYxnv6/iat/DnTbsavfahfo3nzyliOwHtXoK28RBQRrjGOlSWdpFagiNAM964HOctGd1oQWiLVHFRTMRgA4qLcc5zQ5GKp3Vxy26pK0vVjwKS5X/RZv+ubfyNL5pp9wQbaY/8ATNv/AEE0tGaXktz5O0iCSa1s4o8ZaFOvQDaMk1Mkko1q1mtbR7thJ5FtAvDSSP8AKpGfc4z75q5o9mbfR4J7rbg26MI1ORjaMZPf6VJoOoW+m+KNG1i/OLS0vUlmcjhV5Ut9Buz+FfW6wpXXY+ZTU6lnseuWfww0ySxH/CQ3tzd3RG5/s87QwxH0UD7wHq2c+gryn4q+ArLw1dJe2aLLp8xDSAddrHAYHnBB4OOOVOByK+lpDE1qZDIpgdMiUHKlSOoPcV4D8XfE1ldWFvpVtNbzOpWNA33ZNrBnP5qq/ViOxr5729SU05Ns9uNGCg0lY8TvojY374bIQ4BHRlPIP4git6Xxrcv4JTwrc72t4LhHtGzwq7izIw9MnII+lYmtXMUl5LhlZEVYw46NtUAn6ZBro4Phzq9x4cj1Zj5d5LIgtdPaMl5VYgAkj7h6nngDk13yacU2caT5mkew/CX4maLaeEtO0W9ktoLi0zEyyTiIspYkEZ4PXqDXf3fjjw5J58f9pwLuhVgVlRiAG+bkNxjIxXy1qXgLxfp1w9vcaDdSMmMmBfNBBGQeOcEdOKfq2l3MFlp2+x2uI3V0SykR0IbjeSMEntis5Qi2mnuXGTtqtj3PwzrPhyy8Nm0/tC9ht4wMRa1OrXK/vXO5jnoTjb2q/wCDdathNJEkyMjMdu2QNu/KvmqG3zMrG2yNwzuiJHXvxXS2N3faZrU72Me+33bg1pA4iP0yOK5sRStZJ3OnD1Frc+r7dkf5gRg9Knyc15X4I8YG7byZSQygBlbg5r0uzuUnj3A8964L20O2UOvQnlXK571X5zipmIC465qDI3be9JhFaDqJCPs0y/8ATNv5GkzTZzi3m/65t/I0hn//2Q=='

    /**
     * The current account channels enabled by OFM. Identity is static (it is
     * the product, not a reading), so the grid renders instantly and only the
     * *state* comes from the pack over RPC. `accent` drives each card's stripe
     * and logo tile; `login` picks the flow the card offers.
     */
    const CHANNEL_PROVIDERS = [
      { id: 'lobsterai', name: 'LobsterAI', org: '有道', accent: '#FF6A00', note: '龙虾 · 每日签到积分', login: 'browser' },
      { id: 'qoder', name: 'Qoder', org: '阿里系', accent: '#615CED', note: '每日 100 Credits，加密推理端点', login: 'browser' },
      { id: 'qodercn', name: 'Qoder 中国版', org: '阿里系', accent: '#7A6CF0', note: '中国版端点与模型池', login: 'browser' },
      { id: 'trae', name: 'TRAE', org: '字节', accent: '#00BFA6', note: '手机号登录', login: 'browser' },
      { id: 'cline', name: 'Cline', org: 'Cline', accent: '#5B5BD6', note: 'Cline 账号免费额度', login: 'browser' },
      { id: 'loomy', name: 'Loomy', org: '讯飞', accent: '#2F6BFF', note: '微信扫码，或短信验证码备用', login: 'browser+sms' },
      { id: 'raccoon', name: 'Raccoon', org: '商汤', accent: '#00A6A6', note: '手机号登录', login: 'browser' },
      { id: 'minimax', name: 'MiniMax Code', org: 'MiniMax · minimax.cn', accent: '#E4007F', note: '设备码 + PKCE，每日签到', login: 'browser' },
      { id: 'minimaxintl', name: 'MiniMax Code 国际版', org: 'MiniMax · minimax.io', accent: '#C13584', note: '国际站端点：独立账号与积分', login: 'browser' },
      { id: 'zcode', name: 'ZCode', org: '智谱', accent: '#3B6EF6', note: '浏览器登录（需本机可开浏览器）', login: 'browser' },
      { id: 'gemini', name: 'Gemini', org: 'Google Code Assist', accent: '#4285F4', note: '本地回调 OAuth 免费线', login: 'browser' },
    ]

    // Keep the shared provider records unchanged; translate only their display copy.
    function channelDisplay(channel, t) {
      switch (channel.id) {
        case 'lobsterai': return { ...channel, org: t('chan.org.youdao'), note: t('chan.note.lobsterai') }
        case 'qoder': return { ...channel, org: t('chan.org.alibaba'), note: t('chan.note.qoder') }
        case 'qodercn': return { ...channel, name: t('chan.name.qodercn'), org: t('chan.org.alibaba'), note: t('chan.note.qodercn') }
        case 'trae': return { ...channel, org: t('chan.org.bytedance'), note: t('chan.note.trae') }
        case 'cline': return { ...channel, note: t('chan.note.cline') }
        case 'loomy': return { ...channel, org: t('chan.org.iflytek'), note: t('chan.note.loomy') }
        case 'raccoon': return { ...channel, org: t('chan.org.sensetime'), note: t('chan.note.raccoon') }
        case 'minimax': return { ...channel, note: t('chan.note.minimax') }
        case 'minimaxintl': return { ...channel, name: t('chan.name.minimaxintl'), note: t('chan.note.minimaxintl') }
        case 'zcode': return { ...channel, org: t('chan.org.zhipu'), note: t('chan.note.zcode') }
        case 'gemini': return { ...channel, note: t('chan.note.gemini') }
        default: return channel
      }
    }

    /** 与现有 RPC 的能力对应：余额、每日领取及独立签到状态分别判断。 */
    const CHANNEL_CREDITS = {
      lobsterai: { claim: true },
      qoder: { claim: true },
      qodercn: { claim: true },
      trae: { claim: true },
      cline: { unit: 'dollars' },
      loomy: { claim: true },
      raccoon: {},
      minimax: { claim: true, status: true },
      minimaxintl: { claim: true, status: true },
      zcode: { claim: true, unit: 'tokens' },
      gemini: { unit: 'quota', quota: true },
    }

    /**
     * The host RPC the pack registered at `/api/channel-pack`.
     *
     * The pack's own browser half used the shell's connection service; this page
     * does the same instead of proxying through our JSON API, so channel traffic
     * keeps the connection's admission and the credential store stays the only
     * place a token exists. `connection` is read opportunistically: a shell that
     * does not offer it still renders the free and EAC pages, with this one
     * explaining itself instead of breaking.
     */
    const channelRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

    function validateChannelResult(method, value) {
      const fail = () => { throw Object.assign(new Error(`Invalid channel response: ${method}`), { code: 'INVALID_CHANNEL_RESPONSE' }) }
      const record = entry => channelRecord(entry) || fail()
      const optional = (entry, key, valid) => entry[key] === undefined || valid(entry[key]) || fail()
      const text = entry => typeof entry === 'string'
      const identifier = entry => text(entry) && entry.trim() !== ''
      const number = entry => typeof entry === 'number' && Number.isFinite(entry)
      const boolean = entry => typeof entry === 'boolean'
      // Qoder sends an ISO instant. Older hosts may send epoch milliseconds.
      const catalogInstant = entry => {
        let ms = entry
        if (text(entry)) {
          const iso = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(entry)
          if (!iso) return false
          // Check calendar fields before applying the offset. Date.parse alone
          // can silently roll a bad date (e.g. February 30) into the next month.
          const fields = new Date(iso[1] + 'Z')
          if (!Number.isFinite(fields.getTime()) || !fields.toISOString().startsWith(iso[1])) return false
          ms = Date.parse(entry)
        }
        // A remote browser can lag the host that stamped the catalog. Allow
        // five minutes of clock skew without accepting far-future timestamps.
        const maxClockSkewMs = 5 * 60_000
        return Number.isSafeInteger(ms) && ms >= 0 && ms <= Date.now() + maxClockSkewMs
      }
      const array = (entries, check) => {
        if (!Array.isArray(entries)) fail()
        for (const entry of entries) { record(entry); check(entry) }
      }
      if (method === 'provider.status') {
        record(value); record(value.statuses)
        for (const status of Object.values(value.statuses)) {
          record(status); optional(status, 'closed', boolean)
          for (const key of ['accounts', 'models']) {
            if (status[key] === undefined) continue
            record(status[key])
            for (const count of ['total', key === 'accounts' ? 'enabled' : 'disabled']) {
              optional(status[key], count, entry => Number.isSafeInteger(entry) && entry >= 0)
            }
          }
        }
      } else if (['account.list', 'model.list', 'model.refresh', 'credits.status', 'credits.balances'].includes(method)) {
        record(value)
        const key = method === 'model.list' || method === 'model.refresh' ? 'models' : 'accounts'
        array(value[key], entry => {
          if (!identifier(entry[method.startsWith('credits.') ? 'accountId' : 'id'])) fail()
          optional(entry, 'nickname', text); optional(entry, 'name', text); optional(entry, 'error', text)
          for (const flag of ['enabled', 'refreshable', 'disabled', 'dead', 'isFree', 'historical']) optional(entry, flag, boolean)
          if (method === 'credits.status' && entry.status != null) {
            record(entry.status)
            optional(entry.status, 'todayCheckedIn', boolean); optional(entry.status, 'todayCredit', number)
            optional(entry.status, 'actionRequired', boolean); optional(entry.status, 'activityName', text)
          }
          if (method === 'credits.balances' && entry.balance != null) {
            record(entry.balance); optional(entry.balance, 'total', number)
            if (entry.balance.packages !== undefined) array(entry.balance.packages, item => {
              if (!text(item.name) || !number(item.remaining)) fail()
            })
            if (entry.extra != null) {
              record(entry.extra)
              optional(entry.extra, 'dailyCheckInHint', text)
            }
          }
        })
        if ((method === 'model.list' || method === 'model.refresh') && value.catalog != null) {
          record(value.catalog)
          optional(value.catalog, 'source', text); optional(value.catalog, 'snapshotDate', text)
          optional(value.catalog, 'cached', boolean)
          if (value.catalog.cached !== undefined && value.catalog.source !== 'live') fail()
          const { source, refreshedAt } = value.catalog
          if ((source === 'live' || refreshedAt !== undefined) && !catalogInstant(refreshedAt)) fail()
        }
        if (method.startsWith('model.')) optional(value, 'canRefresh', boolean)
        if ((method === 'model.list' || method === 'model.refresh') && value.traeAccounts != null) {
          array(value.traeAccounts, row => {
            if (!identifier(row.accountId)) fail()
            optional(row, 'count', n => Number.isSafeInteger(n) && n >= 0 && n <= value.models.length)
            optional(row, 'retained', boolean)
          })
        }
        if (method === 'model.refresh') {
          if (value.refreshed !== true || value.catalog?.source !== 'live') fail()
          if (typeof value.provider !== 'string' || value.provider !== value.provider.trim() || value.provider === '') fail()
        }
      } else if (method === 'checkin.status') {
        record(value)
        if (!identifier(value.provider)) fail()
        if (!['confirmed', 'partial', 'not-checked-in', 'unknown'].includes(value.state)) fail()
        record(value.accounts)
        for (const field of ['total', 'confirmed', 'notCheckedIn', 'unknown']) {
          const count = value.accounts[field]
          if (!Number.isSafeInteger(count) || count < 0) fail()
        }
        const { total, confirmed, notCheckedIn, unknown } = value.accounts
        if (confirmed + notCheckedIn + unknown !== total) fail()
        if (value.state === 'confirmed' && (!total || confirmed !== total)) fail()
        if (value.state === 'not-checked-in' && (!total || notCheckedIn !== total)) fail()
        if (value.state === 'partial' && (!confirmed || confirmed === total)) fail()
        optional(value, 'checkedAt', entry => catalogInstant(entry))
        optional(value, 'reason', text)
      } else if (method === 'credits.claimAll' && value?.results !== undefined) {
        array(value.results, entry => {
          record(entry.outcome); optional(entry.outcome, 'kind', text); optional(entry.outcome, 'message', text)
          optional(entry.outcome, 'actionRequired', boolean)
        })
      }
      return value
    }

    const channelFailure = (error, t) => error?.code === 'INVALID_CHANNEL_RESPONSE'
      ? t('chan.invalidResponse') : String(error?.message ?? error)

    const supportsCheckinStatus = provider => ['qoder', 'qodercn', 'trae', 'minimax', 'minimaxintl'].includes(provider)
    const checkinStateLabel = (state, t) => state === 'confirmed' ? t('chan.checkin.confirmed')
      : state === 'partial' ? t('chan.checkin.partial')
        : state === 'not-checked-in' ? t('chan.checkin.notCheckedIn')
          : t('chan.checkin.unknown')

    function sameChannelTransport(left, right) {
      return left === right || (left !== null && right !== null
        && typeof left === 'object' && typeof right === 'object'
        && left.connection === right.connection && left.call === right.call)
    }

    function channelTransport(rpc) {
      return typeof rpc?.transport === 'function' ? rpc.transport() : rpc
    }

    function useChannelRpc(ctx) {
      const ctxRef = useRef(ctx)
      ctxRef.current = ctx
      const readTransport = useCallback(() => {
        const current = ctxRef.current
        let connection
        try { connection = current?.connection } catch { /* service not provided yet */ }
        if (connection === undefined || connection === null) {
          try { connection = current?.get?.('connection') } catch { /* service not provided yet */ }
        }
        try {
          const call = connection?.rpc?.call
          return typeof call === 'function' ? { connection, call } : null
        } catch { return null }
      }, [])
      const [transport, setTransport] = useState(readTransport)
      useEffect(() => {
        let alive = true
        const check = () => {
          if (!alive) return
          const next = readTransport()
          setTransport(previous => sameChannelTransport(previous, next) ? previous : next)
        }
        check()
        const timer = setInterval(check, 500)
        return () => { alive = false; clearInterval(timer) }
      }, [readTransport])
      // Context wrappers do not invalidate readers; actual transport replacement does.
      const rpc = useCallback(async (method, payload, timeoutMs = 60_000) => {
        const latest = readTransport()
        if (latest === null) throw new Error('no-connection')
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), timeoutMs)
        try {
          const result = await latest.call.call(latest.connection.rpc, '/api', 'channel-pack', { method, payload }, controller.signal)
          if (result?.ok === true) return validateChannelResult(method, result.value)
          if (result?.ok === false) throw Object.assign(new Error(result.error?.message ?? result.error?.code ?? 'rpc-failed'), { code: result.error?.code })
          return validateChannelResult(method, result)
        } finally { clearTimeout(timer) }
      }, [readTransport, transport])
      rpc.transport = readTransport
      return { available: transport !== null, rpc }
    }

    const ZCODE_PROVIDER_KEY = 'ofm:zcode:login-provider'
    function closeLoginPopup(popup) {
      try { if (popup && !popup.closed) popup.close() } catch { /* best effort */ }
    }

    /** Human text for a millisecond timestamp, or the long-lived marker. */
    function expiryText(entry, t) {
      if (!Number.isFinite(entry?.expiresAt) || entry.expiresAt <= 0) return t('chan.expires.never')
      return ago(entry.expiresAt, t.locale)
    }

    function TraeMaxContextControl({ rpc, t, disabled }) {
      const [preference, setPreference] = useState(null)
      const [saving, setSaving] = useState(false)
      const [failure, setFailure] = useState('')
      const current = useRef(null)
      const accept = value => {
        if (typeof value?.on !== 'boolean' || typeof value.overriddenByEnv !== 'boolean') throw new Error('bad-answer')
        setPreference(value)
      }

      useEffect(() => {
        const owner = { rpc, pending: false }
        current.current = owner
        setPreference(null); setSaving(false); setFailure('')
        if (rpc) {
          void rpc('model.getMaxContext', { provider: 'trae' }).then(value => {
            if (current.current === owner) accept(value)
          }).catch(() => {
            if (current.current === owner) setFailure('read')
          })
        }
        return () => { current.current = null }
      }, [rpc])

      const unavailable = disabled || !rpc || current.current?.rpc !== rpc || !preference || preference.overriddenByEnv
      const toggle = async () => {
        const owner = current.current
        if (unavailable || owner?.rpc !== rpc || owner.pending) return
        const next = !preference.on
        owner.pending = true
        setPreference({ ...preference, on: next }); setSaving(true); setFailure('')
        try {
          const value = await rpc('model.setMaxContext', { provider: 'trae', on: next })
          if (current.current === owner) accept(value)
        } catch {
          if (current.current === owner) { setPreference(preference); setFailure('write') }
        } finally {
          owner.pending = false
          if (current.current === owner) setSaving(false)
        }
      }

      return h('div', null,
        h(Switch, { checked: preference?.on === true, disabled: unavailable || saving, label: t('chan.model.maxContext'), onChange: toggle }),
        h('p', { className: 'ofm_note' }, t('chan.model.maxContextHint')),
        preference?.overriddenByEnv ? h('p', { className: 'ofm_note' }, t('chan.model.maxContextEnv')) : null,
        failure ? h('p', { className: 'ofm_note', role: 'alert' },
          failure === 'read' ? t('chan.model.maxContextReadFailed') : t('chan.model.maxContextWriteFailed')) : null)
    }

    function useTraeAgentSwitch(rpc, disabled, suffix) {
      const [preference, setPreference] = useState(null)
      const [saving, setSaving] = useState(false)
      const [failure, setFailure] = useState('')
      const current = useRef(null)
      const accept = value => {
        if (typeof value?.on !== 'boolean' || typeof value.overriddenByEnv !== 'boolean') throw new Error('bad-answer')
        setPreference(value)
      }

      useEffect(() => {
        const owner = { rpc, pending: false }
        current.current = owner
        setPreference(null); setSaving(false); setFailure('')
        if (rpc) {
          void rpc(`model.get${suffix}`, { provider: 'trae' }).then(value => {
            if (current.current === owner) accept(value)
          }).catch(() => {
            if (current.current === owner) setFailure('read')
          })
        }
        return () => { current.current = null }
      }, [rpc, suffix])

      const unavailable = disabled || !rpc || current.current?.rpc !== rpc || !preference || preference.overriddenByEnv
      const toggle = async () => {
        const owner = current.current
        if (unavailable || owner?.rpc !== rpc || owner.pending) return
        const next = !preference.on
        owner.pending = true
        setPreference({ ...preference, on: next }); setSaving(true); setFailure('')
        try {
          const value = await rpc(`model.set${suffix}`, { provider: 'trae', on: next })
          if (current.current === owner) accept(value)
        } catch {
          if (current.current === owner) { setPreference(preference); setFailure('write') }
        } finally {
          owner.pending = false
          if (current.current === owner) setSaving(false)
        }
      }
      return { preference, saving, failure, unavailable, toggle }
    }

    function TraeAgentSwitchView({ state, label, notes, locked = false, envText, readFailed, writeFailed }) {
      const { preference, saving, failure, unavailable, toggle } = state
      return h('div', { className: locked ? 'ofm_switchlocked' : undefined },
        h(Switch, { checked: preference?.on === true, disabled: unavailable || saving, label, onChange: toggle }),
        notes.map((note, index) => h('p', { key: index, className: 'ofm_note' }, note)),
        preference?.overriddenByEnv ? h('p', { className: 'ofm_note' }, envText) : null,
        failure ? h('p', { className: 'ofm_note', role: 'alert' },
          failure === 'read' ? readFailed : writeFailed) : null)
    }

    /** TRAE 的三个实验通道开关。增量发送只作用于 Agent v3，所以由同一个组件持有三者的状态。 */
    function TraeAgentControls({ rpc, t, disabled }) {
      const v3 = useTraeAgentSwitch(rpc, disabled, 'AgentV3')
      const v5 = useTraeAgentSwitch(rpc, disabled, 'AgentV5')
      // v3 尚未读到、读取失败或正在保存时都按未开启处理，确认保存成功后才放开。
      const locked = v3.preference?.on !== true || v3.saving
      const incremental = useTraeAgentSwitch(rpc, disabled || locked, 'AgentIncremental')
      return h(Fragment, null,
        h(TraeAgentSwitchView, {
          state: v3, label: t('chan.model.agentV3'), notes: [t('chan.model.agentV3Hint')], envText: t('chan.model.agentV3Env'),
          readFailed: t('chan.model.agentV3ReadFailed'), writeFailed: t('chan.model.agentV3WriteFailed'),
        }),
        h(TraeAgentSwitchView, {
          state: v5, label: t('chan.model.agentV5'), notes: [t('chan.model.agentV5Hint')], envText: t('chan.model.agentV5Env'),
          readFailed: t('chan.model.agentV5ReadFailed'), writeFailed: t('chan.model.agentV5WriteFailed'),
        }),
        h(TraeAgentSwitchView, {
          state: incremental, locked, label: t('chan.model.agentIncremental'),
          notes: [
            t('chan.model.agentIncrementalHint'), t('chan.model.agentIncrementalScope'),
            ...v3.preference?.on === false ? [t('chan.model.agentIncrementalNeedsV3')] : [],
          ],
          envText: t('chan.model.agentIncrementalEnv'),
          readFailed: t('chan.model.agentIncrementalReadFailed'), writeFailed: t('chan.model.agentIncrementalWriteFailed'),
        }))
    }

    function ChannelCard(props) {
      const { channel, status, rpc, t, onError, onChanged, compact = false, pending = false, selectable = false, selected = false, onSelect, hidden = false, onHide } = props
      const display = channelDisplay(channel, t)
      const [open, setOpen] = useState(null)
      const [accounts, setAccounts] = useState(undefined)
      const [modelRows, setModels] = useState(undefined)
      const models = modelRows?.filter(model => model.historical !== true)
      const history = modelRows?.filter(model => model.historical === true) ?? []
      const [credits, setCredits] = useState(undefined)
      // 实时积分：每个账号的剩余余额（credits.balances），卡片汇总 + 账号行
      // 逐条展示；随账号列表与领积分动作刷新，另有一个慢轮询兜底。
      const [balances, setBalances] = useState(undefined)
      const [busy, setBusy] = useState('')
      const [notice, setNotice] = useState('')
      const [login, setLogin] = useState(null)
      const [cancelState, setCancelState] = useState('')
      const cancelling = useRef(null)
      const [pollUnreadable, setPollUnreadable] = useState(false)
      const [manualUrl, setManualUrl] = useState('')
      const [manualBusy, setManualBusy] = useState(false)
      const [manualError, setManualError] = useState('')
      const [modelCatalog, setModelCatalog] = useState(undefined)
      const modelBatchPending = useRef(false)
      const modelRequest = useRef(null)
      if (modelRequest.current?.provider !== channel.id || modelRequest.current?.rpc !== rpc) {
        modelRequest.current = { provider: channel.id, rpc, generation: 0 }
      }
      // These dates also cover an older backend without catalog provenance.
      // They are collection dates, never the time a panel was opened/refreshed.
      const catalogValue = modelCatalog?.provider === channel.id ? modelCatalog.value : undefined
      const traeAccounts = channel.id === 'trae' && modelCatalog?.provider === channel.id ? modelCatalog.traeAccounts : undefined
      const canRefresh = modelCatalog?.provider === channel.id && modelCatalog.canRefresh === true
      const liveCatalog = catalogValue?.source === 'live' ? catalogValue : undefined
      const cachedCatalog = liveCatalog?.cached === true
      const liveCatalogTime = liveCatalog === undefined ? '' : new Date(liveCatalog.refreshedAt).toLocaleString()
      const snapshotDate = catalogValue?.source === 'static-snapshot'
        ? catalogValue.snapshotDate
        : liveCatalog !== undefined ? undefined : ({ qoder: '2026-09-21', qodercn: '2026-09-27' })[channel.id]
      const [balanceFailure, setBalanceFailure] = useState(null)
      const balanceError = balanceFailure ? channelFailure(balanceFailure.error, t) : ''
      const [balanceLoading, setBalanceLoading] = useState(false)
      const balancePending = useRef(null)
      const balanceGeneration = useRef(0)
      const claimPending = useRef(false)
      const [readErrors, setReadErrors] = useState({})
      const creditCapability = CHANNEL_CREDITS[channel.id]
      const [zcodeProvider, setZcodeProvider] = useState(() => {
        try { return window.localStorage?.getItem(ZCODE_PROVIDER_KEY) === 'zai' ? 'zai' : 'bigmodel' } catch { return 'bigmodel' }
      })
      const loginAttempt = useRef(null)
      const chooseZcodeProvider = value => {
        if (value !== 'bigmodel' && value !== 'zai') return
        setZcodeProvider(value)
        try { window.localStorage?.setItem(ZCODE_PROVIDER_KEY, value) } catch { /* preference still applies this session */ }
      }
      const balanceLabel = creditCapability?.unit === 'tokens' ? t('chan.credits.tokens')
        : creditCapability?.unit === 'dollars' ? t('chan.credits.dollars')
          : creditCapability?.quota ? t('chan.credits.quota') : t('chan.credits.left')

      const accountsCount = status?.accounts?.total ?? 0
      const enabledCount = status?.accounts?.enabled ?? 0
      // Opening the fold can refresh the catalog after provider.status was read.
      const showingList = open === 'models' && models !== undefined && !readErrors.models
      const modelsTotal = showingList ? models.length : status?.models?.total ?? 0
      const modelsOff = showingList ? models.filter(model => model.disabled === true).length : status?.models?.disabled ?? 0
      const connected = status?.closed !== true && enabledCount > 0
      const chanState = status?.closed === true ? 'off' : connected ? 'on' : 'idle'
      const stateText = pending ? t('chan.state.loading') : status?.closed === true ? t('chan.state.closed') : connected ? t('chan.state.on') : t('chan.state.off')

      const loadAccounts = useCallback(async () => {
        const owner = modelRequest.current
        if (!owner || owner.provider !== channel.id || owner.rpc !== rpc) return
        const generation = owner.accounts = (owner.accounts ?? 0) + 1
        const transport = channelTransport(rpc)
        const current = () => modelRequest.current === owner && owner.accounts === generation
          && sameChannelTransport(transport, channelTransport(rpc))
        try {
          const value = validateChannelResult('account.list', await rpc('account.list', { provider: channel.id }))
          if (!current()) return
          setAccounts(value.accounts)
          setReadErrors(previous => ({ ...previous, accounts: '' }))
        } catch (error) {
          if (current()) {
            setAccounts([]); setReadErrors(previous => ({ ...previous, accounts: channelFailure(error, t) }))
            if (error?.code !== 'INVALID_CHANNEL_RESPONSE') onError(channel, error)
          }
        }
      }, [rpc, channel.id, onError, t])
      const loadModels = useCallback(async () => {
        const owner = modelRequest.current
        if (!owner || owner.provider !== channel.id || owner.rpc !== rpc) return
        const generation = ++owner.generation
        const transport = channelTransport(rpc)
        const current = () => modelRequest.current === owner && owner.generation === generation
          && sameChannelTransport(transport, channelTransport(rpc))
        try {
          const value = validateChannelResult('model.list', await rpc('model.list', { provider: channel.id }))
          if (!current()) return
          setModels(value.models)
          setModelCatalog({ provider: channel.id, value: value?.catalog, canRefresh: value?.canRefresh, traeAccounts: value.traeAccounts })
          setReadErrors(previous => ({ ...previous, models: '' }))
        } catch (error) {
          if (current()) {
            setModels([]); setReadErrors(previous => ({ ...previous, models: channelFailure(error, t) }))
            if (error?.code !== 'INVALID_CHANNEL_RESPONSE') onError(channel, error)
          }
        }
      }, [rpc, channel.id, onError, t])
      const loadCredits = useCallback(async () => {
        if (!CHANNEL_CREDITS[channel.id]?.status) return
        const owner = modelRequest.current
        if (!owner || owner.provider !== channel.id || owner.rpc !== rpc) return
        const generation = owner.credits = (owner.credits ?? 0) + 1
        const transport = channelTransport(rpc)
        const current = () => modelRequest.current === owner && owner.credits === generation
          && sameChannelTransport(transport, channelTransport(rpc))
        try {
          const value = validateChannelResult('credits.status', await rpc('credits.status', { provider: channel.id }))
          if (!current()) return
          setCredits(value.accounts)
          setReadErrors(previous => ({ ...previous, credits: '' }))
        } catch (error) { if (current()) { setCredits([]); setReadErrors(previous => ({ ...previous, credits: channelFailure(error, t) })) } }
      }, [rpc, channel.id, t])
      const loadBalances = useCallback((afterWrite = false) => {
        if (!CHANNEL_CREDITS[channel.id] || !rpc || !modelRequest.current
          || modelRequest.current.provider !== channel.id || modelRequest.current.rpc !== rpc) return Promise.resolve()
        const pending = balancePending.current
        if (!afterWrite && pending?.provider === channel.id && pending.rpc === rpc) return pending.promise
        const generation = ++balanceGeneration.current
        const request = { provider: channel.id, rpc }
        const transport = channelTransport(rpc)
        const current = () => generation === balanceGeneration.current && sameChannelTransport(transport, channelTransport(rpc))
        balancePending.current = request
        setBalanceLoading(true); setBalanceFailure(null)
        request.promise = (async () => {
          try {
            const value = validateChannelResult('credits.balances', await rpc('credits.balances', { provider: channel.id, ...afterWrite ? { force: true } : {} }, 90_000))
            if (current()) setBalances(value.accounts)
          } catch (error) {
            if (current()) {
              setBalances([])
              setBalanceFailure({ error })
            }
          } finally {
            if (current()) setBalanceLoading(false)
            if (balancePending.current === request) balancePending.current = null
          }
        })()
        return request.promise
      }, [rpc, channel.id])
      // The previous connection's account count may be stale after reconnect.
      // Read once from the new transport. Only poll when accounts are possible.
      const readBalance = Boolean(rpc && creditCapability) && status?.closed !== true
      const pollBalances = readBalance && status?.accounts?.total !== 0
      useEffect(() => {
        setBalances(readBalance ? undefined : []); setBalanceFailure(null)
        if (readBalance) void loadBalances()
        else setBalanceLoading(false)
        return () => { balanceGeneration.current++; balancePending.current = null }
      }, [loadBalances, readBalance])
      // A slow heartbeat keeps the numbers honest while the page sits open:
      // balances move whenever a model is used elsewhere, and a stale credit
      // count reads as "I have more quota than I do".
      useEffect(() => {
        if (!pollBalances) return undefined
        const timer = setInterval(() => { void loadBalances() }, 90_000)
        return () => clearInterval(timer)
      }, [pollBalances, loadBalances])
      const balanceOf = accountId => {
        const row = (balances ?? []).find(entry => entry.accountId === accountId)
        return row?.balance === null || row?.balance === undefined ? null : row.balance
      }
      const balancesTotal = (balances ?? []).reduce((sum, row) => sum + (Number.isFinite(row.balance?.total) ? row.balance.total : 0), 0)
      const balancesKnown = (balances ?? []).some(row => Number.isFinite(row.balance?.total))
      const balanceFailures = (balances ?? []).filter(row => row.error || !Number.isFinite(row.balance?.total)).length

      // Refetch what is on screen whenever the pack reports a change for this
      // channel: an account added in another tab, a completed background login,
      // a claim that moved the numbers.
      useEffect(() => {
        const onEvent = () => {
          if (open === 'accounts') { void loadAccounts(); void loadCredits() }
          if (open === 'models') void loadModels()
          void loadBalances()
        }
        window.addEventListener('ofm:channels', onEvent)
        return () => window.removeEventListener('ofm:channels', onEvent)
      }, [open, loadAccounts, loadModels, loadCredits, loadBalances])
      useEffect(() => {
        const owner = modelRequest.current ??= { provider: channel.id, rpc, generation: 0 }
        return () => { if (modelRequest.current === owner) modelRequest.current = null }
      }, [channel.id, rpc])

      const toggle = async fold => {
        if (open === fold) { setOpen(null); return }
        setOpen(fold)
        if (fold === 'accounts') { setAccounts(undefined); await loadAccounts(); void loadCredits(); void loadBalances() }
        if (fold === 'models') { setModels(undefined); await loadModels() }
      }

      // The pack's login is two-phase: `account.create` returns the URL to open
      // *immediately* (a popup opened after a 30-second await is blocked), then
      // the browser flow finishes in the background and `login.poll` sees the
      // credential appear. The placeholder account is real from the first
      // moment, so the card can poll against it.
      useEffect(() => {
        if (loginAttempt.current?.cancelled) {
          loginAttempt.current = null
          setBusy(value => value === 'add' ? '' : value)
        }
        return () => {
          const attempt = loginAttempt.current
          if (attempt) { attempt.cancelled = true; closeLoginPopup(attempt.popup) }
        }
      }, [channel.id])
      useEffect(() => {
        const attempt = loginAttempt.current
        if (!attempt || sameChannelTransport(attempt.transport, channelTransport(rpc))) return
        attempt.cancelled = true
        closeLoginPopup(attempt.popup)
        loginAttempt.current = null
        setBusy(value => value === 'add' ? '' : value)
      }, [rpc])
      const startLogin = async () => {
        if (loginAttempt.current && !loginAttempt.current.cancelled) return
        const attempt = { popup: null, cancelled: false, transport: channelTransport(rpc) }
        const current = () => !attempt.cancelled && sameChannelTransport(attempt.transport, channelTransport(rpc))
        loginAttempt.current = attempt
        setBusy('add'); setNotice('')
        // Reserve inside the click; a delayed RPC would lose transient activation.
        try {
          attempt.popup = window.open('about:blank', '_blank')
          if (attempt.popup) attempt.popup.opener = null
        } catch { closeLoginPopup(attempt.popup); attempt.popup = null }
        try {
          const value = await rpc('account.create', {
            provider: channel.id,
            ...channel.id === 'zcode' ? { zcodeProvider } : {},
          }, 90_000)
          if (!current()) { attempt.cancelled = true; closeLoginPopup(attempt.popup); return }
          const accountId = value?.accountId
          const url = value?.loginUrl
          if (typeof accountId !== 'string' || accountId === '') throw new Error('bad-answer')
          if (typeof url === 'string' && url !== '') {
            const target = new URL(url)
            if (url.length > 2048 || !['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new Error('bad-login-url')
            let opened = false
            try {
              if (attempt.popup && !attempt.popup.closed) {
                attempt.popup.location.replace(url)
                opened = true
                attempt.popup = null
              }
            } catch { /* the host can open it instead */ }
            closeLoginPopup(attempt.popup); attempt.popup = null
            if (!opened) {
              try { opened = (await post('/open-external', { url }, 15_000))?.opened === true } catch { /* manual link remains available */ }
            }
            if (!current()) { attempt.cancelled = true; return }
            if (!opened) {
              try { window.open(url, '_blank', 'noopener') } catch { /* the modal offers the link too */ }
            }
          } else { closeLoginPopup(attempt.popup); attempt.popup = null }
          setPollUnreadable(false)
          setLogin({ accountId, url: typeof url === 'string' ? url : '', startedAt: Date.now() })
          setOpen('accounts')
        } catch (error) {
          closeLoginPopup(attempt.popup)
          if (current()) onError(channel, error)
        } finally {
          if (loginAttempt.current === attempt && !attempt.cancelled) {
            loginAttempt.current = null
            setBusy('')
          }
        }
      }

      const submitManualCallback = async () => {
        if (channel.id !== 'gemini' || !rpc || login === null || manualUrl.trim() === '' || manualPending.current) return
        const owner = manualOwner.current
        const request = {}
        manualPending.current = request
        const current = () => manualOwner.current === owner && manualPending.current === request
        setManualBusy(true); setManualError('')
        try {
          await rpc('account.completeLogin', { accountId: login.accountId, url: manualUrl.trim() })
          if (current()) setManualUrl('')
        } catch (error) {
          if (current()) setManualError(String(error?.message ?? error))
        } finally { if (current()) { manualPending.current = null; setManualBusy(false) } }
      }
      const manualOwner = useRef(null)
      const manualPending = useRef(null)
      useEffect(() => {
        manualOwner.current = {}
        manualPending.current = null
        cancelling.current = null; setCancelState('')
        setManualUrl(''); setManualError(''); setManualBusy(false)
        return () => { manualOwner.current = null; manualPending.current = null; cancelling.current = null }
      }, [login?.accountId, rpc])
      const cancelLogin = async (expired = false) => {
        const accountId = login?.accountId
        if (accountId && ['minimax', 'minimaxintl', 'trae'].includes(channel.id)) {
          if (cancelling.current?.busy) return
          const request = { accountId, busy: true }
          cancelling.current = request
          setCancelState('pending')
          try {
            await rpc('login.cancel', { accountId, provider: channel.id })
          } catch {
            if (cancelling.current === request) { request.busy = false; setCancelState('failed') }
            return
          }
          if (cancelling.current !== request) return
          void loadAccounts()
          onChanged?.()
        }
        manualOwner.current = null; manualPending.current = null
        setManualUrl(''); setLogin(null)
        if (expired) setNotice(t('chan.login.expired'))
        else if (channel.id === 'gemini' && accountId) void rpc('account.delete', { accountId }).catch(() => {})
      }

      // Poll the placeholder until its credential lands. Ten minutes matches the
      // window the pack keeps a pending login link alive for.
      useEffect(() => {
        if (login === null) return undefined
        let alive = true, polling = false
        const timer = setInterval(async () => {
          if (cancelling.current?.accountId === login.accountId) return
          if (Date.now() - login.startedAt > 10 * 60_000) {
            if (alive) await cancelLogin(true)
            return
          }
          if (polling) return
          polling = true
          try {
            const value = await rpc('login.poll', { accountId: login.accountId, provider: channel.id })
            if (!alive || cancelling.current?.accountId === login.accountId) return
            setPollUnreadable(false)
            if (value?.done === true) {
              setLogin(null)
              if (value.success === false) {
                setNotice(t('chan.login.failed').replace('{reason}', value.error ?? '未知原因'))
              } else {
                setNotice(t('chan.login.done').replace('{login}', value.login ?? ''))
                onChanged()
                void loadAccounts()
                void loadCredits()
                void loadCheckin()
                void loadBalances(true)
              }
            } else if (typeof value?.error === 'string' && value.error !== '') {
              setLogin(null)
              setNotice(t('chan.login.failed').replace('{reason}', value.error))
            }
          } catch {
            // A local status read failed. It does not mean the browser grant failed.
            if (alive && !cancelling.current) setPollUnreadable(true)
          } finally { polling = false }
        }, 3000)
        return () => { alive = false; clearInterval(timer) }
      }, [login, rpc, channel.id, t, onChanged, loadAccounts, loadCredits, loadBalances])

      const accountAction = async (key, accountId, fn) => {
        setBusy(key); setNotice('')
        try { await fn() } catch (error) { onError(channel, error) } finally { setBusy('') }
      }

      const batchModels = async (key, write) => {
        if (busy !== '' || modelBatchPending.current || !rpc || !models?.length) return
        modelBatchPending.current = true
        try {
          await accountAction(key, '', async () => {
            await write()
            await loadModels()
            onChanged()
          })
        } finally { modelBatchPending.current = false }
      }
      const setAllModels = disabled => batchModels(disabled ? 'models:hide' : 'models:show',
        () => rpc('model.setAllDisabled', { provider: channel.id, disabled }))
      const freeModelIds = snapshotDate || !models ? [] : models.filter(model => model.isFree === true).map(model => model.id)
      const paidModelIds = freeModelIds.length === 0 ? [] : models.filter(model => model.isFree === false).map(model => model.id)
      const showFreeOnly = () => batchModels('models:free', async () => {
        try {
          // Open the free group first. On second-step failure, the paid group stays
          // unchanged only if the request failed before applying any changes.
          await rpc('model.setDisabledMany', { provider: channel.id, modelIds: freeModelIds, disabled: false })
          await rpc('model.setDisabledMany', { provider: channel.id, modelIds: paidModelIds, disabled: true })
        } catch (error) {
          await loadModels()
          onChanged()
          throw error
        }
      })

      const removeAccount = async accountId => {
        const entry = (accounts ?? []).find(row => row.id === accountId)
        if (typeof window !== 'undefined' && typeof window.confirm === 'function'
          && !window.confirm(t('chan.confirm.delete').replace('{name}', entry?.nickname ?? accountId))) return
        await accountAction('del:' + accountId, accountId, async () => {
          await rpc('account.delete', { accountId })
          onChanged(); await loadAccounts(); void loadBalances(true)
        })
      }

      /**
       * Channel-level on/off (#1160): the whole provider, not one account.
       *
       * Off disables every model and every account (the backend does models
       * first on purpose); on clears the model blacklist and re-enables the
       * accounts. `status.closed` is the resulting state, so the reload after
       * the call is what re-renders the Switch -- never an optimistic local
       * flip, which would show "off" while the write is still in flight.
       */
      const toggleProvider = async () => {
        if (busy !== '' || !rpc || status === undefined) return
        const enable = status?.closed === true
        setBusy('provider'); setNotice('')
        try {
          const value = await rpc('provider.setEnabled', { provider: channel.id, enabled: enable }, 90_000)
          const models = Number(value?.models ?? 0)
          const accounts = Number(value?.accounts ?? 0)
          setNotice((enable ? t('chan.provider.opened') : t('chan.provider.closed'))
            .replace('{models}', String(models)).replace('{accounts}', String(accounts)))
          onChanged(); await loadAccounts(); await loadModels()
        } catch (error) { onError(channel, error) } finally { setBusy('') }
      }

      const claim = async () => {
        if (!creditCapability?.claim || busy !== '' || claimPending.current) return
        claimPending.current = true
        setBusy('claim'); setNotice('')
        try {
          const value = validateChannelResult('credits.claimAll', await rpc('credits.claimAll', { provider: channel.id }, 180_000))
          const summary = value?.summary ?? value
          const claimed = Number(summary?.claimed ?? 0)
          const credit = Number(summary?.totalCredit ?? 0)
          const results = value?.results ?? []
          const failed = results.filter(row => row.outcome?.kind === 'failed')
          const unconfirmed = results.filter(row => row.outcome?.kind === 'unconfirmed')
          const actionHints = [...new Set(results
            .filter(row => row.outcome?.actionRequired === true)
            .map(row => String(row.outcome?.message ?? '').trim()).filter(Boolean))]
          const successText = t('chan.claim.result').replace('{count}', String(claimed)).replace('{credit}', String(credit))
          const failureText = t('chan.claim.failed').replace('{reason}', failed.map(row => row.outcome.message).join('；'))
          const unconfirmedReason = [...new Set(unconfirmed
            .map(row => String(row.outcome?.message ?? '').trim()).filter(Boolean))].join('；')
          const unconfirmedText = t('chan.claim.unconfirmed')
            .replace('{count}', String(unconfirmed.length))
            .replace('{reason}', unconfirmedReason || t('chan.claim.unconfirmedFallback'))
          const notices = []
          if (claimed > 0) notices.push(successText)
          if (actionHints.length > 0) notices.push(actionHints.join('；'))
          if (unconfirmed.length > 0) notices.push(unconfirmedText)
          if (failed.length > 0) notices.push(failureText)
          setNotice(notices.length > 0 ? notices.join('；') : t('chan.claim.none'))
          void loadCredits(); void loadCheckin(); void loadBalances(true)
        } catch (error) { onError(channel, error) } finally { claimPending.current = false; setBusy('') }
      }

      const creditFor = accountId => (credits ?? []).find(row => row.accountId === accountId)?.status ?? null
      const [expanded, setExpanded] = useState(false)
      const [fullBalances, setFullBalances] = useState(() => {
        try { return window.localStorage?.getItem('ofm.credits.full') === 'true' } catch { return false }
      })
      const toggleFullBalances = () => {
        const next = !fullBalances
        setFullBalances(next)
        try { window.localStorage?.setItem('ofm.credits.full', String(next)) } catch { /* keep the preference for this card */ }
        window.dispatchEvent?.(new Event('ofm:credits-display'))
      }
      useEffect(() => {
        const sync = () => {
          try { setFullBalances(window.localStorage?.getItem('ofm.credits.full') === 'true') } catch { /* retain the active choice */ }
        }
        window.addEventListener('ofm:credits-display', sync)
        window.addEventListener('storage', sync)
        return () => { window.removeEventListener('ofm:credits-display', sync); window.removeEventListener('storage', sync) }
      }, [])

      const [checkin, setCheckin] = useState(null)
      const checkinRequest = useRef(0)
      const [catalogNotice, setCatalogNotice] = useState(null)
      useEffect(() => { setCatalogNotice(null); setCheckin(null) }, [rpc, channel.id])
      const modelRefreshPending = useRef(false)
      const loadCheckin = useCallback(async () => {
        if (!rpc || !supportsCheckinStatus(channel.id)) return
        if (status?.accounts?.total === 0) {
          ++checkinRequest.current
          setCheckin(null)
          return
        }
        const owner = modelRequest.current
        if (!owner || owner.provider !== channel.id || owner.rpc !== rpc) return
        const request = ++checkinRequest.current
        const transport = channelTransport(rpc)
        const current = () => checkinRequest.current === request && modelRequest.current === owner
          && sameChannelTransport(transport, channelTransport(rpc))
        try {
          const value = validateChannelResult('checkin.status', await rpc('checkin.status', { provider: channel.id }, 45_000))
          if (!current()) return
          if (value.provider !== channel.id) throw Object.assign(new Error('wrong provider'), { code: 'INVALID_CHANNEL_RESPONSE' })
          setCheckin(value)
        } catch {
          // 旧宿主没有该端点或状态接口失败：显示「未知」，绝不把领取尝试当成功
          if (current()) setCheckin({ state: 'unknown', accounts: null })
        }
      }, [rpc, channel.id, status?.accounts?.total])
      useEffect(() => { void loadCheckin() }, [loadCheckin, status])
      useEffect(() => {
        const onCheckinEvent = () => { void loadCheckin() }
        window.addEventListener('ofm:channels', onCheckinEvent)
        return () => window.removeEventListener('ofm:channels', onCheckinEvent)
      }, [loadCheckin])
      const refreshModels = async () => {
        if (busy !== '' || !rpc || !canRefresh || modelRefreshPending.current) return
        const owner = modelRequest.current
        if (!owner || owner.provider !== channel.id || owner.rpc !== rpc) return
        const transport = channelTransport(rpc)
        const current = () => modelRequest.current === owner && sameChannelTransport(transport, channelTransport(rpc))
        ++owner.generation // Ignore any earlier model.list still in progress.
        const oldTime = liveCatalogTime || snapshotDate || ''
        modelRefreshPending.current = true
        setBusy('models:refresh'); setCatalogNotice(null)
        try {
          const value = validateChannelResult('model.refresh', await rpc('model.refresh', { provider: channel.id }, 90_000))
          if (!current()) return
          if (value.provider !== channel.id) throw Object.assign(new Error('wrong provider'), { code: 'INVALID_CHANNEL_RESPONSE' })
          ++owner.generation
          setModels(value.models)
          setModelCatalog({ provider: channel.id, value: value.catalog, canRefresh: true, traeAccounts: value.traeAccounts })
          setReadErrors(previous => ({ ...previous, models: '' }))
          const newTime = value.catalog.refreshedAt === undefined ? '' : new Date(value.catalog.refreshedAt).toLocaleString()
          setCatalogNotice({ ok: true, text: t('chan.model.refreshed').replace('{time}', newTime) })
          onChanged()
        } catch (error) {
          if (!current()) return
          const reason = error?.code === 'INVALID_CHANNEL_RESPONSE' ? t('chan.invalidResponse') : String(error?.message ?? error)
          setModelCatalog(previous => previous?.provider === channel.id && previous.value?.source === 'live'
            && previous.value.cached !== true
            ? { ...previous, value: { ...previous.value, cached: true } } : previous)
          setCatalogNotice({ ok: false, text: oldTime
            ? t('chan.model.refreshKept').replace('{time}', oldTime).replace('{reason}', reason)
            : t('chan.model.refreshKeptNoTime').replace('{reason}', reason) })
        } finally {
          modelRefreshPending.current = false
          setBusy('')
        }
      }
      const checkinState = checkin?.provider === channel.id && ['confirmed', 'partial', 'not-checked-in'].includes(checkin?.state) ? checkin.state : 'unknown'
      const checkinLabel = checkinStateLabel(checkinState, t)
      const checkinDetail = checkin?.provider === channel.id && checkin?.accounts
        ? t('chan.checkin.detail')
            .replace('{confirmed}', String(checkin.accounts.confirmed))
            .replace('{total}', String(checkin.accounts.total))
            .replace('{unknown}', String(checkin.accounts.unknown))
        : checkinLabel

      const card = h('article', {
        className: `ofm_chan ${compact ? 'compact' : 'ofm_glass'}${status?.closed === true ? ' off' : ''}`,
        'data-state': chanState,
        'data-channel': channel.id,
        style: { '--chan-accent': channel.accent },
      },
        h('div', { className: 'ofm_chanhead' },
          selectable ? h('input', { type: 'checkbox', className: 'ofm_chansel', checked: selected, 'aria-label': t('chan.select'), onChange: () => onSelect?.(channel.id) }) : null,
          h('span', { className: 'ofm_chanlogo', 'aria-hidden': 'true' },
            CHANNEL_ICONS[channel.id] !== undefined
              ? h('img', { src: CHANNEL_ICONS[channel.id], alt: '' })
              : display.name.slice(0, 2).toUpperCase()),
          h('span', { className: 'ofm_chanid' },
            h('b', null, display.name),
            h('span', null, display.org)),
          h('span', { className: 'ofm_chanstate' },
            h('span', { className: `ofm_dot ${connected ? 'ok' : status?.closed === true ? 'err' : ''}` }),
            stateText),
          // Channel-level off switch (#1160). The backend already implements
          // provider.setEnabled -- off disables every model AND every account,
          // on clears the blacklist and re-enables them -- but the page had no
          // control for it, so the only way to stop a channel was per-account.
          // Same Switch the auto-check-in row uses; status.closed is its state.
          h(Switch, {
            checked: status?.closed !== true,
            label: t('chan.providerSwitch'),
            disabled: busy !== '' || !rpc || status === undefined,
            onChange: () => void toggleProvider(),
          }),
          onHide ? h('button', { type: 'button', className: 'ofm_btn ghost ofm_chanhide', onClick: () => onHide(channel.id) }, hidden ? t('chan.unhide') : t('chan.hide')) : null),
        h('p', { className: 'ofm_note' }, display.note),
        snapshotDate ? h('p', { className: 'ofm_note', 'data-model-catalog': 'static-snapshot' },
          t('chan.model.snapshot').replace('{date}', snapshotDate)) : null,
        liveCatalog ? h('p', { className: 'ofm_note', 'data-model-catalog': cachedCatalog ? 'cached' : 'live' },
          cachedCatalog ? t('chan.model.cached').replace('{time}', liveCatalogTime)
            : t('chan.model.live').replace('{time}', liveCatalogTime)) : null,
        h('div', { className: 'ofm_chanmeta' },
          h('span', null, `${t('chan.meta.accounts')} `, h('b', null, `${enabledCount}/${accountsCount}`)),
          h('span', null, `${t('chan.meta.models')} `, h('b', null, modelsTotal === 0 ? '—' : `${modelsTotal - modelsOff}/${modelsTotal}`)),
          supportsCheckinStatus(channel.id) ? h('span', {
            className: `ofm_tagpill ofm_checkin${checkinState === 'confirmed' ? ' free' : ''}`,
            'data-checkin-state': checkinState,
            role: 'status',
            title: checkinDetail,
          }, `${t('chan.checkin.label')} `, h('b', null, checkinLabel)) : null,
          creditCapability ? h('span', { className: 'ofm_creditsummary' },
            h('span', { className: 'ofm_credittotal' },
              `${balanceLabel} `,
              h('b', null, balanceLoading ? '…' : balancesKnown
                ? creditCapability.quota ? t('chan.credits.loaded').replace('{count}', String((balances ?? []).filter(row => Number.isFinite(row.balance?.total)).length)) : balanceText(balancesTotal, creditCapability, t.locale, fullBalances)
                : balances === undefined ? '…' : '—')),
            !creditCapability.quota && creditCapability.unit !== 'dollars' ? h('button', {
              type: 'button', className: 'ofm_minibtn', disabled: busy !== '', 'aria-pressed': fullBalances, onClick: toggleFullBalances,
            }, t('chan.credits.full')) : null) : null),
        balanceError !== '' ? h('div', { className: 'ofm_balanceerror', role: 'alert' },
          h('span', null, t('chan.credits.failed').replace('{reason}', balanceError)),
          h('button', { type: 'button', className: 'ofm_btn ghost', disabled: balanceLoading || busy !== '' || !rpc, onClick: () => void loadBalances(true) }, t('retry'))) : null,
        compact ? h('div', { className: 'ofm_directoryactions' },
          h('span', { className: 'ofm_id' }, channel.id),
          h('button', {
            type: 'button', className: `ofm_btn ${accountsCount > 0 || expanded ? 'ghost' : 'primary'}`,
            disabled: !rpc || busy !== '', 'aria-expanded': expanded,
            'aria-controls': `ofm-channel-${channel.id}`,
            onClick: () => {
              if (expanded) { setExpanded(false); return }
              setExpanded(true)
              if (accountsCount > 0) { if (open !== 'accounts') void toggle('accounts') }
              else void startLogin()
            },
          }, expanded ? t('chan.collapse') : accountsCount > 0 ? t('chan.manage') : t('chan.connect'))) : null,
        !compact || expanded ? h('div', {
          className: compact ? 'ofm_directorydetail' : undefined, id: `ofm-channel-${channel.id}`,
        },
        h('div', { className: 'ofm_chanacts' },
          onHide ? h('button', {
            type: 'button', className: 'ofm_btn ghost', disabled: busy !== '',
            onClick: () => onHide(channel.id),
          }, hidden ? t('chan.unhide') : t('chan.hide')) : null,
          channel.id === 'zcode' ? h('div', { className: 'ofm_seg', role: 'group', 'aria-label': t('chan.zcode.provider') },
            h('button', {
              type: 'button', disabled: busy !== '' || !rpc,
              'aria-pressed': zcodeProvider === 'bigmodel',
              onClick: () => chooseZcodeProvider('bigmodel'),
            }, t('chan.zcode.bigmodel')),
            h('button', {
              type: 'button', disabled: busy !== '' || !rpc,
              'aria-pressed': zcodeProvider === 'zai',
              onClick: () => chooseZcodeProvider('zai'),
            }, t('chan.zcode.zai'))) : null,
          h('button', { type: 'button', className: 'ofm_btn', disabled: busy !== '' || !rpc, 'aria-busy': busy === 'add' ? 'true' : undefined, onClick: startLogin }, busy === 'add' ? '…' : t('chan.act.add')),
          // The same operation as the header Switch, also offered as a button
          // for the closed state, where the card body is the only place users
          // look for "turn it back on".
          status?.closed === true ? h('button', {
            type: 'button', className: 'ofm_btn ghost', disabled: busy !== '' || !rpc, 'aria-busy': busy === 'provider' ? 'true' : undefined,
            onClick: () => void toggleProvider(),
          }, busy === 'provider' ? '…' : t('chan.act.providerOn')) : null,
          accountsCount > 0 ? h('button', {
            type: 'button', className: 'ofm_btn ghost', disabled: busy !== '' || !rpc, 'aria-busy': busy === 'refreshAll' ? 'true' : undefined,
            onClick: () => accountAction('refreshAll', '', async () => {
              for (const row of accounts ?? await rpc('account.list', { provider: channel.id }).then(value => validateChannelResult('account.list', value).accounts)) {
                try { await rpc('account.refresh', { accountId: row.id }, 90_000) } catch (error) { onError(channel, error) }
              }
              onChanged(); await loadAccounts(); void loadBalances(true)
            }),
          }, busy === 'refreshAll' ? '…' : t('chan.act.refresh')) : null,
          creditCapability ? h('button', {
            type: 'button', className: 'ofm_btn ghost', disabled: balanceLoading || busy !== '' || !rpc,
            'aria-busy': balanceLoading ? 'true' : undefined, onClick: () => void loadBalances(true),
          }, balanceLoading ? t('chan.credits.loading') : t('chan.credits.refresh')) : null,
          creditCapability?.claim ? h('button', {
            type: 'button', className: 'ofm_btn ghost', disabled: busy !== '' || !rpc, 'aria-busy': busy === 'claim' ? 'true' : undefined,
            onClick: claim,
          }, busy === 'claim' ? '…' : t('chan.act.claim')) : null,
          h('button', { type: 'button', className: 'ofm_foldtoggle', disabled: !rpc, 'data-open': open === 'accounts' ? 'true' : 'false', onClick: () => void toggle('accounts') },
            h('svg', { viewBox: '0 0 12 12', 'aria-hidden': 'true' }, h('path', { d: 'M3 1.5l6 4.5-6 4.5z' })),
            t('chan.fold.accounts'), accounts === undefined ? null : ` (${accounts.length})`),
          h('button', { type: 'button', className: 'ofm_foldtoggle', disabled: !rpc, 'data-open': open === 'models' ? 'true' : 'false', onClick: () => void toggle('models') },
            h('svg', { viewBox: '0 0 12 12', 'aria-hidden': 'true' }, h('path', { d: 'M3 1.5l6 4.5-6 4.5z' })),
            t('chan.fold.models'), models === undefined || readErrors.models ? null : ` (${modelsTotal})`)),
        notice !== '' ? h('p', { className: 'ofm_note' }, notice) : null,
        ...Object.entries(readErrors).filter(([, reason]) => reason).map(([key, reason]) => h('div', { key, className: 'ofm_callout ofm_error', role: 'alert' },
          h('span', null, t('chan.error').replace('{reason}', reason)),
          h('button', { type: 'button', className: 'ofm_btn ghost', disabled: !rpc || busy !== '', onClick: () => void ({ accounts: loadAccounts, models: loadModels, credits: loadCredits })[key]() }, t('retry')))),
        balanceError === '' && balanceFailures > 0 ? h('p', { className: 'ofm_balanceerror', role: 'status' },
            t('chan.credits.partial').replace('{count}', String(balanceFailures))) : null,
        open === 'accounts' ? h('div', { className: 'ofm_chanfold' },
          accounts === undefined ? h('div', { className: 'ofm_skel', style: { minHeight: 44 } })
            : accounts.length === 0 ? readErrors.accounts ? null : h('p', { className: 'ofm_note' }, t('chan.noAccount'))
              : h('div', { className: 'ofm_acctlist' }, accounts.map((row, index) => {
                const credit = creditFor(row.id)
                const pending = row.refreshable !== true && !Number.isFinite(row.expiresAt)
                // 账号顺序就是自动选号与限流换号的候选优先级（见 account-pool.ts 的
                // reorderAccounts）。面板给一对上/下按钮把这件事暴露出来：后端
                // account.reorder 早就实现了，只是一直没有入口。
                const moveAccount = to => accountAction(`move:${row.id}`, row.id, async () => {
                  const ids = accounts.map(account => account.id)
                  const from = ids.indexOf(row.id)
                  if (from < 0 || to < 0 || to >= ids.length || to === from) return
                  ids.splice(to, 0, ids.splice(from, 1)[0])
                  await rpc('account.reorder', { provider: channel.id, orderedIds: ids })
                  onChanged()
                  await loadAccounts()
                })
                return h('div', { className: 'ofm_acct' + (pending ? ' pending' : ''), key: row.id },
                  h('span', { className: 'ofm_acctname', title: row.nickname ?? row.id }, row.nickname ?? row.id),
                  h('span', { className: 'ofm_acctmeta' }, row.enabled === false ? t('chan.disabled') : t('chan.enabled'), ' · ', expiryText(row, t)),
                  credit?.todayCheckedIn === true && Number.isFinite(credit.todayCredit) ? h('span', { className: 'ofm_creditbadge' },
                    t('chan.credit.today').replace('{credit}', String(credit.todayCredit))) : null,
                  (() => {
                    const balance = balanceOf(row.id)
                    if (!creditCapability) return null
                    if (balanceLoading) return h('span', { className: 'ofm_note' }, t('chan.credits.loading'))
                    const result = (balances ?? []).find(entry => entry.accountId === row.id)
                    if (balance === null || !Number.isFinite(balance.total)) return h('span', { className: 'ofm_balanceerror' },
                      balanceError ? t('chan.credits.failed').replace('{reason}', balanceError)
                        : result?.error || t('chan.credits.unavailable'))
                    const reading = creditCapability.quota
                      ? (balance.packages ?? []).map(pkg => `${pkg.name} ${pkg.remaining}%`).join(' · ') || '—'
                      : balanceText(balance.total, creditCapability, t.locale, fullBalances)
                    const manualCheckinHint = balance.total === 0
                      ? (result?.extra?.dailyCheckInHint
                        || (credit?.actionRequired === true && credit?.todayCheckedIn === false ? credit.activityName : ''))
                      : ''
                    return h('span', { className: 'ofm_creditbadge strong', title: balanceLabel },
                      `${balanceLabel} ${reading}`,
                      channel.id === 'zcode' ? h('span', { className: 'ofm_note' }, t('chan.credits.zcodeHint')) : null,
                      manualCheckinHint ? h('span', { className: 'ofm_note' }, manualCheckinHint) : null)
                  })(),
                  h('span', { className: 'ofm_acctacts' },
                    index > 0 ? h('button', {
                      type: 'button', className: 'ofm_minibtn',
                      disabled: busy !== '' || !rpc, title: t('chan.act.moveUpHint'),
                      'aria-label': t('chan.act.moveUpHint'),
                      onClick: () => void moveAccount(index - 1),
                    }, t('chan.act.moveUp')) : null,
                    index < accounts.length - 1 ? h('button', {
                      type: 'button', className: 'ofm_minibtn',
                      disabled: busy !== '' || !rpc, title: t('chan.act.moveDownHint'),
                      'aria-label': t('chan.act.moveDownHint'),
                      onClick: () => void moveAccount(index + 1),
                    }, t('chan.act.moveDown')) : null,
                    h('button', {
                      type: 'button', className: 'ofm_minibtn', disabled: busy !== '' || !rpc,
                      onClick: () => accountAction('test:' + row.id, row.id, async () => {
                        const value = await rpc('account.test', { accountId: row.id }, 90_000)
                        // The RPC envelope is `ok: true` here even when the probe
                        // failed — `account.test` reports the outcome *inside*
                        // `value`, so a failed probe lands on this branch with its
                        // reason in `value.message`. Reading `value.error` (which
                        // the server never sets) printed an empty reason: the
                        // user saw "测试失败：" and nothing else (#681).
                        setNotice(value?.ok === false
                          ? t('chan.test.failed').replace('{reason}', value?.error ?? value?.message ?? '')
                          : t('chan.test.ok').replace('{ms}', String(value?.ms ?? value?.latencyMs ?? '—')))
                      }),
                    }, t('chan.act.test')),
                    h('button', {
                      type: 'button', className: 'ofm_minibtn', disabled: busy !== '' || !rpc,
                      onClick: () => accountAction('refresh:' + row.id, row.id, async () => {
                        await rpc('account.refresh', { accountId: row.id }, 90_000)
                        onChanged(); await loadAccounts(); void loadBalances(true)
                      }),
                    }, t('chan.act.refresh')),
                    h('button', {
                      type: 'button', className: 'ofm_minibtn', disabled: busy !== '' || !rpc,
                      onClick: () => accountAction('toggle:' + row.id, row.id, async () => {
                        await rpc('account.update', { accountId: row.id, patch: { enabled: row.enabled === false } })
                        onChanged(); await loadAccounts()
                      }),
                    }, row.enabled === false ? t('chan.act.enable') : t('chan.act.disable')),
                    h('button', {
                      type: 'button', className: 'ofm_minibtn danger', disabled: busy !== '' || !rpc,
                      onClick: () => void removeAccount(row.id),
                    }, t('chan.act.delete'))))
              }))) : null,
        open === 'models' ? h('div', { className: 'ofm_chanfold' },
          channel.id === 'trae' ? h(TraeMaxContextControl, { rpc, t, disabled: busy !== '' }) : null,
          channel.id === 'trae' ? h(TraeAgentControls, { rpc, t, disabled: busy !== '' }) : null,
          snapshotDate && !canRefresh ? h('p', { className: 'ofm_note', role: 'status' }, t('chan.model.refreshUnavailable'))
            : liveCatalog ? h('p', { className: 'ofm_note', role: 'status', 'data-model-catalog': cachedCatalog ? 'cached' : 'live' },
              cachedCatalog ? t('chan.model.cachedNote') : t('chan.model.liveNote'))
              : null,
          catalogNotice ? h('p', { className: 'ofm_note', role: catalogNotice.ok ? 'status' : 'alert', 'data-model-refresh': catalogNotice.ok ? 'ok' : 'kept' }, catalogNotice.text) : null,
          canRefresh ? h('p', { className: 'ofm_note', 'data-model-refresh-guide': 'true' }, t('chan.model.refreshGuide')) : null,
          models === undefined ? h('div', { className: 'ofm_skel', style: { minHeight: 44 } })
            : h(Fragment, null,
                h('div', { className: 'ofm_row' },
                  models.length > 0 ? h('span', { className: 'ofm_note' }, t('chan.model.enabledCount')
                    .replace('{enabled}', String(modelsTotal - modelsOff))
                    .replace('{total}', String(modelsTotal))) : null,
                  canRefresh ? h('button', {
                    type: 'button', className: 'ofm_btn ghost', disabled: busy !== '' || !rpc,
                    title: t('chan.model.refreshHint'), 'aria-busy': busy === 'models:refresh' ? 'true' : undefined,
                    onClick: () => void refreshModels(),
                  }, busy === 'models:refresh' ? t('chan.model.refreshing') : t('chan.model.refresh')) : null,
                  models.length > 0 ? h('button', {
                    type: 'button', className: 'ofm_btn ghost', disabled: busy !== '' || !rpc,
                    title: t('chan.model.allScope'), 'aria-busy': busy === 'models:show' ? 'true' : undefined,
                    onClick: () => void setAllModels(false),
                  }, t('chan.model.enableAll')) : null,
                  models.length > 0 ? h('button', {
                    type: 'button', className: 'ofm_btn ghost', disabled: busy !== '' || !rpc,
                    title: t('chan.model.allScope'), 'aria-busy': busy === 'models:hide' ? 'true' : undefined,
                    onClick: () => void setAllModels(true),
                  }, t('chan.model.disableAll')) : null,
                  models.length > 0 && paidModelIds.length > 0 ? h('button', {
                    type: 'button', className: 'ofm_btn ghost', disabled: busy !== '' || !rpc,
                    title: t('chan.model.freeOnlyHint'), 'aria-busy': busy === 'models:free' ? 'true' : undefined,
                    onClick: () => void showFreeOnly(),
                  }, t('chan.model.freeOnly')) : null),
                traeAccounts === null ? h('p', { className: 'ofm_note' }, t('chan.model.traeFallback'))
                  : traeAccounts?.length ? h('p', { className: 'ofm_note' },
                    t('chan.model.traeUnion'), ' ', traeAccounts.map((row, index) => {
                      const name = accounts?.find(item => item.id === row.accountId)?.nickname || '#' + (index + 1)
                      return name + ' · ' + (row.count ?? '—') + (row.retained ? ' ' + t('chan.model.traeCached') : '')
                    }).join(' / ')) : null,
                models.length === 0 ? h('p', { className: 'ofm_note' }, '—') : renderModels(models),
                history.length ? h('details', { className: 'ofm_note' },
                  h('summary', null, t('chan.model.history').replace('{count}', String(history.length))),
                  h('p', null, t('chan.model.historyHint')), renderModels(history)) : null
              )) : null) : null)

      function renderModels(rows) {
        return h('div', { className: 'ofm_modellist' }, rows.map(model => h('div', {
                className: 'ofm_modelrow' + (model.disabled === true ? ' off' : ''),
                key: model.id,
              },
                h('span', { className: 'ofm_id', title: model.id }, model.historical ? model.id : snapshotDate
                  ? t('chan.model.snapshotPrice').replace('{name}', model.name ?? model.id)
                  : liveCatalog
                    ? (cachedCatalog
                      ? t('chan.model.cachedPrice').replace('{name}', model.name ?? model.id)
                      : t('chan.model.livePrice').replace('{name}', model.name ?? model.id))
                    : model.name ?? model.id),
                model.isFree === true && !snapshotDate ? h('span', { className: 'ofm_tagpill free' }, t('chan.model.free')) : null,
                model.dead === true ? h('span', { className: 'ofm_tagpill dead' }, t('chan.model.dead')) : null,
                model.disabled === true ? h('span', { className: 'ofm_tagpill' }, t('chan.model.hidden')) : null,
                h('button', {
                  type: 'button', className: 'ofm_minibtn', disabled: busy !== '' || !rpc,
                  onClick: () => accountAction('model:' + model.id, '', async () => {
                    if (model.dead === true) await rpc('model.clearDead', { provider: channel.id, modelId: model.id })
                    else await rpc('model.setDisabled', { provider: channel.id, modelId: model.id, disabled: model.disabled !== true })
                    await loadModels(); onChanged()
                  }),
                }, model.dead === true ? t('chan.model.restore') : model.historical ? t('chan.model.unhideHistory')
                  : model.disabled === true ? t('chan.model.on') : t('chan.model.off')))))
      }

      const modal = login === null ? null : h('div', { className: 'ofm_scrim' },
        h('div', { className: 'ofm_modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('chan.login.title').replace('{name}', display.name) },
          h('div', { className: 'ofm_modalhead' }, t('chan.login.title').replace('{name}', display.name)),
          h('div', { className: 'ofm_modalbody ofm_loginbody' },
            h('div', { className: 'ofm_loginstep' }, h('b', null, '1'), h('span', null, t('chan.login.step1'))),
            h('div', { className: 'ofm_loginstep' }, h('b', null, '2'), h('span', null, t('chan.login.step2'))),
            channel.id === 'gemini' ? h('div', { style: { display: 'grid', gap: 8, margin: '4px 0 10px' } },
              h('p', { className: 'ofm_note' }, t('chan.login.manualHint')),
              h('input', {
                className: 'ofm_input',
                type: 'password', autoComplete: 'off', maxLength: 16384,
                'aria-label': t('chan.login.manualSubmit'),
                value: manualUrl,
                placeholder: 'http://localhost:42749/oauth-callback?code=...&state=...',
                spellCheck: false,
                onChange: e => setManualUrl(e.target.value),
              }),
              h('button', {
                type: 'button', className: 'ofm_btn ghost',
                disabled: manualBusy || manualUrl.trim() === '',
                'aria-busy': manualBusy ? 'true' : undefined,
                onClick: () => void submitManualCallback(),
              }, manualBusy ? '…' : t('chan.login.manualSubmit')),
              manualError === '' ? null : h('p', { className: 'ofm_note', role: 'alert' }, manualError),
            ) : null,
            login.url === '' ? null : h('code', { className: 'ofm_mono', style: { wordBreak: 'break-all', whiteSpace: 'pre-wrap' } }, login.url),
            cancelState === 'failed'
              ? h('p', { role: 'alert' }, t('chan.login.cancelFailed'))
              : h('p', { role: 'status', className: pollUnreadable && !cancelState ? undefined : 'ofm_note ofm_scanline' },
                cancelState === 'pending' ? t('chan.login.cancelling')
                  : pollUnreadable ? t('chan.login.statusUnavailable') : t('chan.login.waiting'))),
          h('div', { className: 'ofm_modalfoot' },
            login.url === '' || cancelState ? null : h('a', { className: 'ofm_btn primary', href: login.url, target: '_blank', rel: 'noreferrer noopener' }, t('chan.login.open')),
            h('button', { type: 'button', className: 'ofm_btn ghost', disabled: cancelState === 'pending', onClick: () => cancelLogin() }, t('chan.login.cancel')))))

      return h(Fragment, null, card, modal)
    }

    const CHANNEL_BACKUP_MAX_BYTES = 8 * 1024 * 1024

    function SubagentAllowlistTools({ t, rpc, enabled }) {
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState(null)
      const pending = useRef(null)
      useEffect(() => {
        setBusy(false); setNotice(null)
        return () => { if (pending.current) { pending.current.cancelled = true; pending.current = null } }
      }, [rpc])
      const run = async () => {
        if (!enabled || !rpc || pending.current) return
        const request = { transport: channelTransport(rpc), cancelled: false }
        const current = () => pending.current === request && !request.cancelled
          && sameChannelTransport(request.transport, channelTransport(rpc))
        pending.current = request
        setBusy(true); setNotice(null)
        try {
          const value = await rpc('subagent.allowlist.sync', {}, 120_000)
          if (!current()) return
          const count = entry => Number.isSafeInteger(entry) && entry >= 0
          if (value?.applied !== true || value?.mode !== 'config-editor' || !count(value.added) || !count(value.total)) {
            throw new Error('invalid-sync-response')
          }
          setNotice({ key: 'chan.subagent.done', enabled: value.enabled, values: { added: String(value.added), total: String(value.total) }, error: false })
        } catch (error) {
          if (!current()) return
          const key = error?.code === 'config-editor-unavailable' ? 'chan.subagent.editorUnavailable'
            : error?.code === 'subagent-settings-unavailable' ? 'chan.subagent.settingsUnavailable'
              : 'chan.subagent.failed'
          setNotice({ key, values: key === 'chan.subagent.failed' ? { reason: String(error?.message ?? error) } : {}, error: true })
        } finally {
          if (pending.current === request) {
            pending.current = null
            if (!request.cancelled) setBusy(false)
          }
        }
      }
      const message = notice === null ? ''
        : notice.key === 'chan.subagent.done'
          ? (notice.enabled === false ? t('chan.subagent.savedDisabled') : t('chan.subagent.done'))
            .replace('{added}', String(notice.values.added ?? '')).replace('{total}', String(notice.values.total ?? ''))
          : notice.key === 'chan.subagent.failed'
            ? t('chan.subagent.failed').replace('{reason}', String(notice.values.reason ?? ''))
            : notice.key === 'chan.subagent.editorUnavailable'
              ? t('chan.subagent.editorUnavailable')
              : t('chan.subagent.settingsUnavailable')
      return h('section', { 'aria-label': t('chan.subagent.title'), 'data-subagent-allowlist': '' },
        h('div', { className: 'ofm_row' },
          h('button', {
            type: 'button', className: 'ofm_btn ghost', disabled: !enabled || busy,
            'aria-busy': busy ? 'true' : undefined, onClick: () => void run(),
          }, busy ? t('chan.subagent.running') : t('chan.subagent.sync'))),
        h('p', { className: 'ofm_note' }, t('chan.subagent.note')),
        notice ? h('p', { className: 'ofm_note', role: notice.error ? 'alert' : 'status' }, message) : null)
    }

    function ChannelBackupTools({ t, rpc, enabled, onChanged }) {
      const [busy, setBusy] = useState('')
      const [notice, setNotice] = useState(null)
      const input = useRef(null)
      const pending = useRef(null)
      const downloads = useRef(new Map())
      useEffect(() => {
        setBusy(''); setNotice(null)
        return () => {
          if (pending.current) pending.current.cancelled = true
          pending.current = null
          for (const [url, timer] of downloads.current) { clearTimeout(timer); URL.revokeObjectURL(url) }
          downloads.current.clear()
        }
      }, [rpc])
      // Guard before React's next render as well as while buttons are disabled.
      // Payloads stay local to the operation; only fixed copy and counts reach UI.
      const run = async (kind, action) => {
        if (!enabled || !rpc || pending.current) return
        const request = { transport: channelTransport(rpc), cancelled: false }
        const current = () => pending.current === request && !request.cancelled
          && sameChannelTransport(request.transport, channelTransport(rpc))
        pending.current = request
        setBusy(kind); setNotice(null)
        const report = (key, values = {}, error = false) => {
          if (current()) setNotice({ key, values, error })
        }
        try { await action({ current, report }) }
        catch { report(`chan.backup.${kind}Failed`, {}, true) }
        finally {
          if (pending.current === request) {
            pending.current = null
            if (!request.cancelled) setBusy('')
          }
        }
      }
      const exportFile = () => run('export', async ({ current, report }) => {
        const value = await rpc('backup.export', {})
        if (!current()) return
        if (!value?.payload || typeof value.payload !== 'object') throw new Error('invalid-backup-response')
        const blob = new Blob([JSON.stringify(value.payload, null, 2)], { type: 'application/json' })
        if (blob.size > CHANNEL_BACKUP_MAX_BYTES) { report('chan.backup.tooBig', {}, true); return }
        const url = URL.createObjectURL(blob)
        try {
          const link = document.createElement('a')
          link.href = url
          link.download = `ofm-channels-${new Date().toISOString().slice(0, 10)}.json`
          link.click()
          const timer = setTimeout(() => { URL.revokeObjectURL(url); downloads.current.delete(url) }, 60_000)
          downloads.current.set(url, timer)
        } catch (error) { URL.revokeObjectURL(url); throw error }
        report('chan.backup.exported', { warnings: Array.isArray(value.warnings) ? value.warnings.length : 0 })
      })
      const importFile = event => {
        const selected = event.target.files?.[0]
        event.target.value = ''
        if (!selected) return
        return run('import', async ({ current, report }) => {
          if (selected.size > CHANNEL_BACKUP_MAX_BYTES) { report('chan.backup.tooBig', {}, true); return }
          let payload
          try { payload = JSON.parse(await selected.text()) }
          catch { report('chan.backup.invalidJson', {}, true); return }
          if (!current() || !window.confirm(t('chan.backup.confirm'))) return
          const value = await rpc('backup.import', { payload })
          if (!current()) return
          const count = value => Number.isInteger(value) && value >= 0 ? value : 0
          report('chan.backup.imported', {
            accounts: count(value?.accountsImported), credentials: count(value?.credentialsImported),
            expired: count(value?.expiredAccounts), missing: count(value?.missingCredentials),
            skipped: Array.isArray(value?.skipped) ? value.skipped.length : 0,
          })
          onChanged()
        })
      }
      const message = notice ? Object.entries(notice.values).reduce((text, [key, value]) => text.replace(`{${key}}`, String(value)), t(notice.key)) : ''
      const warning = notice?.key === 'chan.backup.exported' && notice.values.warnings > 0
        ? t('chan.backup.exportWarnings').replace('{count}', String(notice.values.warnings))
        : notice?.key === 'chan.backup.imported' && (notice.values.expired + notice.values.missing + notice.values.skipped) > 0
          ? Object.entries(notice.values).reduce((text, [key, value]) => text.replace(`{${key}}`, String(value)), t('chan.backup.importWarnings')) : ''
      return h('section', { 'aria-label': t('chan.backup.title') },
        h('div', { className: 'ofm_row' },
          h('button', {
            type: 'button', className: 'ofm_btn ghost', disabled: !enabled || busy !== '',
            'aria-busy': busy === 'export' ? 'true' : undefined, 'aria-describedby': 'ofm-channel-backup-note', onClick: exportFile,
          }, t('chan.backup.export')),
          h('button', {
            type: 'button', className: 'ofm_btn ghost', disabled: !enabled || busy !== '',
            'aria-busy': busy === 'import' ? 'true' : undefined, 'aria-describedby': 'ofm-channel-backup-note',
            onClick: () => { if (enabled && !pending.current) input.current?.click() },
          }, t('chan.backup.import')),
          h('input', { ref: input, type: 'file', hidden: true, disabled: !enabled || busy !== '', accept: '.json,application/json', onChange: importFile })),
        h('p', { className: 'ofm_note', id: 'ofm-channel-backup-note' }, t('chan.backup.note')),
        notice ? h('p', { className: 'ofm_note', role: notice.error ? 'alert' : 'status' }, message, warning ? ` ${warning}` : '') : null)
    }

    function RateLimitSpreadControls({ t, rpc, enabled }) {
      const [config, setConfig] = useState(null)
      const [saving, setSaving] = useState(false)
      const [failed, setFailed] = useState(false)
      const owner = useRef(null)
      const valid = data => typeof data?.delay === 'boolean' && typeof data?.rotation === 'boolean'
        && typeof data?.primaryOnly === 'boolean'
      useEffect(() => {
        const current = { rpc, pending: false }
        owner.current = current
        setFailed(false); setSaving(false); setConfig(null)
        if (enabled && rpc) {
          void rpc('rateLimit.spread', {}, 30_000).then(value => {
            if (owner.current === current && valid(value?.rateLimitSpread)) setConfig(value.rateLimitSpread)
          }).catch(() => { /* Older packs do not expose these controls. */ })
        }
        return () => { if (owner.current === current) owner.current = null }
      }, [enabled, rpc])
      if (!enabled || !config || owner.current?.rpc !== rpc) return null
      const toggle = async key => {
        const current = owner.current
        if (!current || current.rpc !== rpc || current.pending) return
        current.pending = true
        setSaving(true); setFailed(false)
        try {
          const value = await rpc('rateLimit.spread', { [key]: !config[key] }, 60_000)
          if (owner.current !== current) return
          if (!valid(value?.rateLimitSpread)) throw new Error('invalid spread response')
          setConfig(value.rateLimitSpread)
        } catch {
          if (owner.current === current) setFailed(true)
        } finally {
          current.pending = false
          if (owner.current === current) setSaving(false)
        }
      }
      return h('div', { className: 'ofm_row', 'data-rate-limit-spread': '', 'aria-busy': saving },
        h('span', { className: 'ofm_note' }, t('chan.spread.title')),
        h('span', { title: t('chan.spread.delayHint') },
          h(Switch, { checked: config.delay, disabled: saving, label: t('chan.spread.delay'), onChange: () => toggle('delay') })),
        h('span', { title: config.primaryOnly ? t('chan.spread.primaryOnlyConflict') : t('chan.spread.rotationHint') },
          h(Switch, {
            checked: config.rotation, disabled: saving || config.primaryOnly,
            label: t('chan.spread.rotation'), onChange: () => toggle('rotation'),
          })),
        h('span', { title: t('chan.spread.primaryOnlyHint') },
          h(Switch, {
            checked: config.primaryOnly, disabled: saving,
            label: t('chan.spread.primaryOnly'), onChange: () => toggle('primaryOnly'),
          })),
        failed ? h('span', { className: 'ofm_note', role: 'alert' }, t('chan.spread.saveFailed'))
          : config.primaryOnly ? h('span', { className: 'ofm_note' }, t('chan.spread.primaryOnlyConflict'))
            : !config.delay && !config.rotation ? h('span', { className: 'ofm_note' }, t('chan.spread.off')) : null)
    }

    function ChannelsPage(props) {
      const { t, ctx, summary, goStudio, stats } = props
      const { available, rpc } = useChannelRpc(ctx)
      const [query, setQuery] = useState('')
      const [filter, setFilter] = useState('')
      const [source, setSource] = useState('classic')
      const [nativeKind, setNativeKind] = useState('account')
      const [preferences, setPreferences] = useState({ order: [], hidden: [] })
      const [managing, setManaging] = useState(false)
      const [selectedKeys, setSelectedKeys] = useState([])
      const [showHidden, setShowHidden] = useState(false)
      const [prefsBusy, setPrefsBusy] = useState(false)
      const prefKey = (kind, id) => `${kind}:${id}`
      useEffect(() => {
        let live = true
        api('/channels/preferences').then(value => {
          if (live && value?.preferences) setPreferences(value.preferences)
        }).catch(() => {})
        return () => { live = false }
      }, [])
      const savePreferences = async next => {
        const previous = preferences
        setPreferences(next); setPrefsBusy(true)
        try {
          const value = await post('/channels/preferences', next, 20000)
          if (value?.preferences) setPreferences(value.preferences)
        } catch (error) {
          setPreferences(previous)
          setPrefsBusy(false)
          showToast({ title: t('chan.error').replace('{reason}', String(error?.message ?? error)).slice(0, 120), tone: 'warn' })
          return
        }
        finally { setPrefsBusy(false) }
      }
      const usageByKey = useMemo(() => {
        const catalog = new Map((summary?.catalog ?? []).map(row => [row.id, row]))
        const map = new Map()
        for (const row of stats?.models ?? []) {
          const entry = catalog.get(row.id)
          const key = entry?.packageId && entry?.providerId
            ? prefKey('native', `${entry.packageId}/${entry.providerId}`)
            : entry?.channel ? prefKey('classic', entry.channel) : ''
          if (key) map.set(key, (map.get(key) ?? 0) + (Number(row.calls) || 0))
        }
        return map
      }, [summary?.catalog, stats?.models])
      const orderIndex = useMemo(() => new Map(preferences.order.map((key, index) => [key, index])), [preferences.order])
      const hiddenSet = useMemo(() => new Set(preferences.hidden), [preferences.hidden])
      const compareChannels = (kind, left, right, leftConnected, rightConnected) => {
        const leftKey = prefKey(kind, left.id), rightKey = prefKey(kind, right.id)
        const leftOrder = orderIndex.get(leftKey), rightOrder = orderIndex.get(rightKey)
        if (leftOrder !== undefined || rightOrder !== undefined) return (leftOrder ?? Number.MAX_SAFE_INTEGER) - (rightOrder ?? Number.MAX_SAFE_INTEGER)
        const leftUse = usageByKey.get(leftKey) ?? 0, rightUse = usageByKey.get(rightKey) ?? 0
        if (leftUse !== rightUse) return rightUse - leftUse
        if (leftConnected !== rightConnected) return rightConnected ? 1 : -1
        return (left.name ?? '').localeCompare(right.name ?? '')
      }
      const toggleSelected = key => setSelectedKeys(current => current.includes(key) ? current.filter(value => value !== key) : [...current, key])
      const applyOrder = (kind, currentRows, move) => {
        const keys = currentRows.map(row => prefKey(kind, row.id))
        const chosen = keys.filter(key => selectedKeys.includes(key))
        if (!chosen.length) return
        const rest = keys.filter(key => !selectedKeys.includes(key))
        let nextKeys
        if (move === 'top') nextKeys = [...chosen, ...rest]
        else {
          const first = keys.indexOf(chosen[0]), last = keys.lastIndexOf(chosen[chosen.length - 1])
          const target = move === 'up'
            ? Math.max(0, keys.slice(0, first).filter(key => !selectedKeys.includes(key)).length - 1)
            : Math.min(rest.length, keys.slice(0, last + 1).filter(key => !selectedKeys.includes(key)).length + 1)
          nextKeys = [...rest.slice(0, target), ...chosen, ...rest.slice(target)]
        }
        const sourceKeys = new Set(keys)
        const other = preferences.order.filter(key => !sourceKeys.has(key))
        void savePreferences({ ...preferences, order: [...other, ...nextKeys] })
      }
      // The pack runs a daily auto check-in engine across the credit channels;
      // this page is where it is switched and watched (usage.autoCheckin).
      const [auto, setAuto] = useState(undefined)
      const loadAuto = useCallback(async () => {
        if (!available) return
        try { const value = await rpc('usage.autoCheckin', {}, 30_000); setAuto(value?.autoCheckin ?? null) } catch { setAuto(null) }
      }, [available, rpc])
      useEffect(() => { void loadAuto() }, [loadAuto])
      const toggleAuto = async () => {
        try { const value = await rpc('usage.autoCheckin', { enabled: auto?.enabled !== true }, 60_000); setAuto(value?.autoCheckin ?? null) } catch { /* the status refresh tells */ }
      }
      const [statuses, setStatuses] = useState(undefined)
      const [error, setError] = useState('')
      const pack = summary?.channels ?? { state: 'pending', error: '' }
      // The pack is what answers this page's RPC, so *the RPC answering* is the
      // readiness signal — the summary's `channels` bit can be a step behind:
      // it is read when the page mounts, while the pack's dynamic import may
      // still be in flight, and a page that trusted it would show an empty grid
      // for as long as that stale read lasted. The summary state is then only
      // the failure *reason* when the probes never come back.
      const [ready, setReady] = useState(pack.state === 'ready')

      const statusGeneration = useRef(0)
      const statusRetry = useRef(null)
      const statusRequest = useRef(0)
      const statusApplied = useRef(0)
      const loadStatus = useCallback(async (attempt = 0, generation = statusGeneration.current) => {
        if (attempt === 0) { clearTimeout(statusRetry.current); statusRetry.current = null }
        if (!available) return
        const request = ++statusRequest.current
        const transport = channelTransport(rpc)
        const current = () => generation === statusGeneration.current && request >= statusApplied.current
          && sameChannelTransport(transport, channelTransport(rpc))
        try {
          const value = validateChannelResult('provider.status', await rpc('provider.status', { providers: CHANNEL_PROVIDERS.map(row => row.id) }))
          if (!current()) return
          statusApplied.current = request
          setStatuses(value.statuses)
          setReady(true)
          setError('')
        } catch (err) {
          if (!current()) return
          // The pack imports asynchronously on a cold start; retry a bounded
          // few times before believing the failure and surfacing the reason.
          if (attempt < 4 && err?.code !== 'INVALID_CHANNEL_RESPONSE') {
            clearTimeout(statusRetry.current)
            statusRetry.current = setTimeout(() => { if (current()) void loadStatus(attempt + 1, generation) }, 4000)
            return
          }
          statusApplied.current = request
          setError(channelFailure(err, t))
        }
      }, [available, rpc, t])

      useEffect(() => {
        void loadStatus()
        return () => { statusGeneration.current++; clearTimeout(statusRetry.current); statusRetry.current = null }
      }, [loadStatus])
      // A second poll loop, slow: the pack pushes nothing for accounts changed
      // in another window, and a stale count on this page is the kind of quiet
      // wrongness that reads as a bug. Local actions refresh immediately.
      useEffect(() => {
        if (!available) return undefined
        const timer = setInterval(() => { void loadStatus() }, 45_000)
        return () => clearInterval(timer)
      }, [available, loadStatus])

      const onChanged = useCallback(() => {
        void loadStatus()
        try { window.dispatchEvent(new CustomEvent('ofm:channels')) } catch { /* no window */ }
      }, [loadStatus])

      const onError = useCallback((channel, err) => {
        const reason = channelFailure(err, t)
        showToast({ title: t('chan.error').replace('{reason}', reason).slice(0, 120), body: channelDisplay(channel, t).name, tone: 'warn' })
      }, [t])

      const stateOf = channel => !available ? 'disconnected' : statuses?.[channel.id]?.closed === true ? 'closed'
        : (statuses?.[channel.id]?.accounts?.enabled ?? 0) > 0 ? 'connected' : 'disconnected'
      const connected = CHANNEL_PROVIDERS.filter(row => stateOf(row) === 'connected').length
      const needle = query.trim().toLowerCase()
      const rows = CHANNEL_PROVIDERS.filter(channel => {
        if (!showHidden && !managing && hiddenSet.has(prefKey('classic', channel.id))) return false
        const display = channelDisplay(channel, t)
        return (filter === '' || (statuses !== undefined || !available) && stateOf(channel) === filter)
          && (needle === '' || `${channel.id} ${channel.name} ${channel.org} ${display.name} ${display.org}`.toLowerCase().includes(needle))
      })
        .sort((left, right) => compareChannels('classic', left, right, stateOf(left) === 'connected', stateOf(right) === 'connected'))
      const nativeChannels = summary?.nativeChannels ?? []
      const nativeAccountChannels = nativeChannels.filter(channel => channel.kind !== 'tool')
      const nativeRows = nativeChannels.filter(channel => {
        if (!showHidden && !managing && hiddenSet.has(prefKey('native', channel.id))) return false
        if (nativeKind === 'account' && channel.kind === 'tool') return false
        if (nativeKind === 'tool' && channel.kind !== 'tool') return false
        const connected = channel.state !== 'disabled' && channel.accounts.enabled > 0
        return (filter === '' || (filter === 'connected' ? connected : filter === 'closed' ? false : !connected))
          && (needle === '' || `${channel.name} ${channel.providerId} ${channel.packageId}`.toLowerCase().includes(needle))
      }).sort((left, right) => compareChannels('native', left, right, left.accounts.enabled > 0, right.accounts.enabled > 0))
      const nativeConnected = nativeAccountChannels.filter(channel => channel.state !== 'disabled' && channel.accounts.enabled > 0).length
      const failed = !ready && pack.state === 'failed'

      return h('div', { className: 'ofm_page' },
        h('header', { className: 'ofm_directoryhero' },
          h('div', { className: 'ofm_pagehead' },
            h('div', { className: 'ofm_pagetitle' },
              h('h2', null, t('chan.title')),
              h('p', { className: 'ofm_pagesub' }, t('chan.sub'))),
            h('div', { className: 'ofm_pills' },
            h(EffectBadge, { t, kind: 'live' }),
              h(Pill, { strong: true, tone: ready ? 'ok' : failed ? 'err' : 'warn' },
                ready ? `${connected}/${CHANNEL_PROVIDERS.length} ${t('chan.state.on')}` : t('chan.state.off')),
              h(Pill, null, `${t('chan.sourceNative')} ${nativeConnected}/${nativeAccountChannels.length}`),
              h(Pill, null, `${t('chan.meta.accounts')} ${statuses === undefined ? '—' : CHANNEL_PROVIDERS.reduce((sum, row) => sum + (statuses[row.id]?.accounts?.enabled ?? 0), 0)}`))),
          source === 'classic' && auto != null ? h('div', { className: 'ofm_row' },
            h(Switch, { checked: auto.enabled === true, label: t('chan.auto.title'), onChange: () => void toggleAuto() }),
            h(Pill, { tone: auto.running === true ? 'warn' : auto.ranToday === true ? 'ok' : '' },
              auto.running === true ? t('chan.auto.running') : auto.ranToday === true ? t('chan.auto.ran') : t('chan.auto.off')),
            typeof auto.lastResult === 'string' && auto.lastResult !== '' ? h('span', { className: 'ofm_note', title: auto.lastResult }, t('chan.auto.last').replace('{result}', auto.lastResult.length > 60 ? `${auto.lastResult.slice(0, 60)}…` : auto.lastResult)) : null) : null,
          source === 'classic' ? h(RateLimitSpreadControls, { t, rpc, enabled: available && ready }) : null,
          source === 'classic' ? h(SubagentAllowlistTools, { t, rpc, enabled: available && ready }) : null,
          source === 'classic' ? h(ChannelBackupTools, { t, rpc, enabled: available && ready, onChanged }) : null),
        h('div', { className: 'ofm_seg', role: 'tablist', 'aria-label': t('chan.title') },
          [['classic', t('chan.sourceClassic'), CHANNEL_PROVIDERS.length], ['native', t('chan.sourceNative'), nativeAccountChannels.length]].map(([id, label, total]) =>
            h('button', { key: id, role: 'tab', type: 'button', 'aria-selected': source === id, 'data-on': source === id ? 'true' : 'false', onClick: () => { setSource(id); setFilter(''); setSelectedKeys([]) } },
              label, h('span', { className: 'ofm_note' }, ` ${total}`)))),
        h('div', { className: 'ofm_row ofm_chanmanage', 'data-busy': prefsBusy ? 'true' : undefined },
          h('button', { type: 'button', className: 'ofm_btn ghost', onClick: () => { setManaging(value => !value); setSelectedKeys([]) } },
            managing ? t('chan.manageDone') : t('chan.manageOrder')),
          h('label', { className: 'ofm_note' },
            h('input', { type: 'checkbox', checked: showHidden, onChange: event => setShowHidden(event.target.checked) }),
            ` ${t('chan.showHidden')}${preferences.hidden.length ? ` (${preferences.hidden.length})` : ''}`),
          managing && selectedKeys.length ? [
            h('span', { className: 'ofm_note', key: 'count' }, t('chan.selectedCount').replace('{n}', String(selectedKeys.length))),
            h('button', { key: 'top', type: 'button', className: 'ofm_btn ghost', onClick: () => applyOrder(source, source === 'native' ? nativeRows : rows, 'top') }, t('chan.moveTop')),
            h('button', { key: 'up', type: 'button', className: 'ofm_btn ghost', onClick: () => applyOrder(source, source === 'native' ? nativeRows : rows, 'up') }, t('chan.moveUp')),
            h('button', { key: 'down', type: 'button', className: 'ofm_btn ghost', onClick: () => applyOrder(source, source === 'native' ? nativeRows : rows, 'down') }, t('chan.moveDown')),
            h('button', { key: 'hide', type: 'button', className: 'ofm_btn ghost', onClick: () => void savePreferences({ ...preferences, hidden: [...new Set([...preferences.hidden, ...selectedKeys])] }) }, t('chan.hide')),
            h('button', { key: 'unhide', type: 'button', className: 'ofm_btn ghost', onClick: () => void savePreferences({ ...preferences, hidden: preferences.hidden.filter(key => !selectedKeys.includes(key)) }) }, t('chan.unhide')),
            h('button', { key: 'clear', type: 'button', className: 'ofm_btn ghost', onClick: () => setSelectedKeys([]) }, t('chan.clearSelection')),
          ] : null),
        source === 'native'
          ? [
              h('div', { className: 'ofm_directorytools' },
                h('label', null, t('chan.search'),
                  h('input', { className: 'ofm_input', type: 'search', value: query, placeholder: t('chan.search'), onChange: event => setQuery(event.target.value) })),
                h('label', null, t('chan.filterStatus'),
                  h('select', { className: 'ofm_input', 'aria-label': t('chan.filterStatus'), value: filter, onChange: event => setFilter(event.target.value) },
                    h('option', { value: '' }, t('chan.filterAll')),
                    h('option', { value: 'connected' }, t('chan.state.on')),
                    h('option', { value: 'disconnected' }, t('chan.state.off')))),
                h('label', null, t('chan.filterKind'),
                  h('select', { className: 'ofm_input', 'aria-label': t('chan.filterKind'), value: nativeKind, onChange: event => setNativeKind(event.target.value) },
                    h('option', { value: 'account' }, t('chan.kindAccount')),
                    h('option', { value: 'tool' }, t('chan.kindTool')),
                    h('option', { value: 'all' }, t('chan.kindAll'))))),
              h('div', { className: 'ofm_directorycount', role: 'status' }, t('chan.sourceHint')),
              nativeRows.length === 0 ? h('p', { className: 'ofm_note' }, t('chan.filterEmpty')) : null,
              h('div', { className: 'ofm_directory' }, nativeRows.map(channel => h('div', { className: 'ofm_card ofm_channel', key: channel.id, 'data-native-channel': channel.id, 'data-hidden': hiddenSet.has(prefKey('native', channel.id)) ? 'true' : undefined },
                h('div', { className: 'ofm_channelhead' },
                  managing ? h('input', { type: 'checkbox', className: 'ofm_chansel', checked: selectedKeys.includes(prefKey('native', channel.id)), 'aria-label': t('chan.select'), onChange: () => toggleSelected(prefKey('native', channel.id)) }) : null,
                  h('strong', null, channel.name),
                  h(Pill, { tone: channel.state === 'ready' ? 'ok' : channel.state === 'disabled' ? 'err' : 'warn' },
                    channel.state === 'ready' ? t('chan.state.on') : channel.state === 'disabled' ? t('chan.state.closed') : t('chan.state.off'))),
                h('div', { className: 'ofm_row' },
                  h('span', { className: 'ofm_note' }, `${channel.packageId} / ${channel.providerId}`),
                  h('span', { className: 'ofm_note' }, t('chan.nativeAccounts').replace('{n}', String(channel.accounts.total))),
                  h('span', { className: 'ofm_note' }, t('chan.nativeAuth').replace('{n}', String(channel.auth.methods)))),
                h('div', { className: 'ofm_row' },
                  h('button', { type: 'button', className: 'ofm_btn', onClick: () => goStudio?.('native') }, t('chan.manageNative')),
                  h('button', { type: 'button', className: 'ofm_btn ghost', onClick: () => {
                    const key = prefKey('native', channel.id)
                    const hidden = hiddenSet.has(key)
                    void savePreferences({ ...preferences, hidden: hidden ? preferences.hidden.filter(value => value !== key) : [...preferences.hidden, key] })
                  } }, hiddenSet.has(prefKey('native', channel.id)) ? t('chan.unhide') : t('chan.hide'))))))
            ]
          : [
              failed ? h('div', { className: 'ofm_callout ofm_error' },
                h('div', null, t('chan.pack.failed').replace('{reason}', pack.error ?? ''), h('div', { className: 'ofm_note' }, t('chan.pack.hint')))) : null,
              !available ? h('div', { className: 'ofm_callout' }, h('div', null, t('chan.rpc.unavailable'))) : null,
              h('div', { className: 'ofm_directorytools' },
                h('label', null, t('chan.search'),
                  h('input', { className: 'ofm_input', type: 'search', value: query, placeholder: t('chan.search'), onChange: event => setQuery(event.target.value) })),
                h('label', null, t('chan.filterStatus'),
                  h('select', { className: 'ofm_input', 'aria-label': t('chan.filterStatus'), value: filter, onChange: event => setFilter(event.target.value) },
                    h('option', { value: '' }, t('chan.filterAll')),
                    h('option', { value: 'connected' }, t('chan.state.on')),
                    h('option', { value: 'disconnected' }, t('chan.state.off')),
                    h('option', { value: 'closed' }, t('chan.state.closed'))))),
              h('div', { className: 'ofm_directorycount', role: 'status' },
                t('chan.showing').replace('{shown}', String(rows.length)).replace('{total}', String(CHANNEL_PROVIDERS.length))),
              rows.length === 0 ? h('p', { className: 'ofm_note' }, t('chan.filterEmpty')) : null,
              h('div', { className: 'ofm_directory' }, rows.map(channel => h(ChannelCard, {
                key: channel.id,
                channel,
                status: available ? statuses?.[channel.id] : undefined,
                rpc: available && ready ? rpc : null,
                compact: true,
                pending: available && statuses === undefined && !failed && error === '',
                t,
                onError,
                onChanged,
                selectable: managing,
                selected: selectedKeys.includes(prefKey('classic', channel.id)),
                onSelect: () => toggleSelected(prefKey('classic', channel.id)),
                hidden: hiddenSet.has(prefKey('classic', channel.id)),
                onHide: id => {
                  const key = prefKey('classic', id)
                  const hidden = hiddenSet.has(key)
                  void savePreferences({ ...preferences, hidden: hidden ? preferences.hidden.filter(value => value !== key) : [...preferences.hidden, key] })
                },
              }))),
              error !== '' && !failed ? h('div', { className: 'ofm_callout ofm_error', role: 'alert' },
                h('span', null, t('chan.error').replace('{reason}', error)),
                h('button', { type: 'button', className: 'ofm_btn ghost', onClick: () => void loadStatus() }, t('retry'))) : null
            ])
    }

    // ── 数据看板 / 运行日志 / 网关设置 ────────────────────────────────────────
    // The absorbed pack keeps a per-request token ledger (channel → provider →
    // account → model trees, plus a ring of individual requests). These three
    // pages are its reading surface, modelled on the standalone gateway
    // consoles users already know: KPI cards, an account pivot, a model
    // performance table, a paginated request log and the gateway's switches.
