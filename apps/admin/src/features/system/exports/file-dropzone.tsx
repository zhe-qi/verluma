import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { m } from '@/paraglide/messages.js'
import { LoaderCircle, Upload } from 'lucide-react'
import { useRef, useState } from 'react'

interface FileDropzoneProps {
  readonly accept: string
  readonly file?: File
  readonly disabled?: boolean
  readonly pending?: boolean
  readonly errorId?: string
  readonly onFilesChange: (files: File[]) => void
}

export function FileDropzone({
  accept,
  file,
  disabled,
  pending,
  errorId,
  onFilesChange,
}: FileDropzoneProps) {
  const input = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)

  return (
    <div
      data-slot="file-dropzone"
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes('Files')) {
          return
        }
        event.preventDefault()
        event.dataTransfer.dropEffect = disabled ? 'none' : 'copy'
        setDragging(!disabled)
      }}
      onDragLeave={(event) => {
        if (
          !(event.relatedTarget instanceof Node) ||
          !event.currentTarget.contains(event.relatedTarget)
        ) {
          setDragging(false)
        }
      }}
      onDrop={(event) => {
        event.preventDefault()
        setDragging(false)
        if (!disabled && event.dataTransfer.files.length > 0) {
          onFilesChange(Array.from(event.dataTransfer.files))
        }
      }}
    >
      <Input
        ref={input}
        className="hidden"
        type="file"
        accept={accept}
        disabled={disabled}
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? [])
          event.currentTarget.value = ''
          onFilesChange(files)
        }}
      />
      <Button
        type="button"
        variant="outline"
        className="data-[dragging]:border-primary data-[dragging]:bg-primary/5 h-auto min-h-32 w-full flex-col gap-2 border-dashed px-4 py-4 whitespace-normal sm:min-h-36"
        data-dragging={dragging && !disabled ? '' : undefined}
        aria-invalid={Boolean(errorId)}
        aria-describedby={errorId}
        disabled={disabled}
        onClick={() => input.current?.click()}
      >
        {pending ? (
          <LoaderCircle
            className="text-muted-foreground size-6 motion-safe:animate-spin"
            aria-hidden
          />
        ) : (
          <Upload className="text-muted-foreground size-6" aria-hidden />
        )}
        <span className="pointer-events-none w-full truncate" title={file?.name}>
          {file?.name ?? m.file_dropzone_prompt()}
        </span>
        {file && (
          <span className="text-muted-foreground pointer-events-none text-xs">
            {pending ? m.transfer_import_validating() : m.file_dropzone_replace()}
          </span>
        )}
      </Button>
      <p role="status" className="sr-only">
        {pending ? m.transfer_import_validating() : ''}
      </p>
    </div>
  )
}
