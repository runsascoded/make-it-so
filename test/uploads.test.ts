import { describe, expect, it } from 'vitest'
import { uploadName } from '../src/uploads'

describe('uploadName', () => {
  it("keeps a base name's safe characters, with the type's extension", () => {
    expect([
      uploadName('IMG_2041.HEIC.jpeg', 'image/jpeg'),
      uploadName('C:\\Users\\me\\Forest Trail (final).png', 'image/png'),
      uploadName('../../.bashrc', 'image/gif'),
      uploadName('', 'application/pdf'),
      uploadName(`${'x'.repeat(100)}.webp`, 'image/webp'),
    ]).toEqual(['IMG_2041.HEIC.jpg', 'Forest-Trail-final.png', 'bashrc.gif', 'upload.pdf', `${'x'.repeat(75)}.webp`])
    expect(() => uploadName('x.svg', 'image/svg+xml')).toThrow('not an upload type: image/svg+xml')
  })
})
